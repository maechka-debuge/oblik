-- Склад матеріалів, техкарти і собівартість.
-- Документи (прихід, виготовлення, інвентаризація, списання) — джерело правди.
-- Журнал stock_moves і prod_costs повністю будуються з документів функцією rebuild_stock().

create table if not exists materials (id text primary key, data jsonb not null, updated_at timestamptz not null default now(), updated_by bigint);
create table if not exists cards     (id text primary key, data jsonb not null, updated_at timestamptz not null default now(), updated_by bigint);
create table if not exists stockdocs (id text primary key, data jsonb not null, updated_at timestamptz not null default now(), updated_by bigint);

create table if not exists stock_moves (
  id bigserial primary key,
  date date not null,
  material_id text not null,
  qty numeric not null,
  kind text not null,          -- in | make | scrap | count
  doc_id text not null,
  price numeric,
  at numeric not null default 0 -- коли внесено документ, мс: порядок записів у межах дня
);
create index if not exists stock_moves_mat on stock_moves (material_id, date);
create table if not exists stock_prices (material_id text not null, date date not null, price numeric not null, primary key (material_id, date));
create table if not exists prod_costs (production_id text primary key, materials numeric not null, missing boolean not null, card_id text);
create table if not exists jobs (name text primary key, last_at timestamptz not null);

alter table materials enable row level security;
alter table cards enable row level security;
alter table stockdocs enable row level security;
alter table stock_moves enable row level security;
alter table stock_prices enable row level security;
alter table prod_costs enable row level security;
alter table jobs enable row level security;
grant all on table materials, cards, stockdocs, stock_moves, stock_prices, prod_costs, jobs to service_role;
grant usage, select on sequence stock_moves_id_seq to service_role;
revoke all on table materials, cards, stockdocs, stock_moves, stock_prices, prod_costs, jobs from anon, authenticated;

create or replace function to_num(t text) returns numeric language sql immutable as
$$ select case when t ~ '^\s*-?\d+(\.\d+)?([eE][-+]?\d+)?\s*$' then t::numeric end $$;
create or replace function to_day(t text) returns date language sql immutable as
$$ select case when t ~ '^\d{4}-\d{2}-\d{2}$' then to_date(t, 'YYYY-MM-DD') end $$;

-- Техкарта, що діє на дату: остання з початком не пізніше дати, інакше найперша.
create or replace function card_at(p_product text, p_date date) returns text language sql stable as $$
  select id from cards
  where data->>'productId' = p_product
  order by (coalesce(to_day(data->>'from'), '1900-01-01') <= p_date) desc,
    case when coalesce(to_day(data->>'from'), '1900-01-01') <= p_date then to_day(data->>'from') end desc nulls last,
    to_day(data->>'from') asc, id
  limit 1
$$;

-- Матеріал-комплект виробу: рядок техкарти з матеріалом типу kit, інакше умовний «kit:<виріб>».
create or replace function kit_of(p_product text, p_date date) returns text language sql stable as $$
  select coalesce((
    select m.id from cards c, jsonb_array_elements(coalesce(c.data->'lines', '[]'::jsonb)) l
    join materials m on m.id = l->>'materialId' and m.data->>'kind' = 'kit'
    where c.id = card_at(p_product, p_date) order by m.id limit 1
  ), 'kit:' || p_product)
$$;

create or replace function price_at(p_material text, p_date date) returns numeric language sql stable as $$
  select coalesce(
    (select price from stock_prices where material_id = p_material and date <= p_date order by date desc limit 1),
    (select nullif(to_num(data->>'startPrice'), 0) from materials where id = p_material),
    (select price from stock_prices where material_id = p_material order by date limit 1))
$$;

create or replace function rebuild_stock() returns void language plpgsql security definer set search_path = public as $$
declare r record;
begin
  perform pg_advisory_xact_lock(740021);
  -- Умови потрібні: Supabase забороняє delete без where у запитах через API.
  delete from stock_moves where id is not null; delete from stock_prices where material_id is not null; delete from prod_costs where production_id is not null;

  -- Прихід. Ціна: сума позиції; без неї — залишок суми рахунку, якщо всі позиції без суми одного матеріалу.
  insert into stock_moves (date, material_id, qty, kind, doc_id, price, at)
  with rc as (
    select id, to_day(data->>'date') as d, to_num(data->>'qty') as q, nullif(to_num(data->>'sum'), 0) as s,
      nullif(data->>'invoiceId', '') as inv, coalesce(to_num(data->>'createdAt'), 0) as at,
      coalesce(nullif(data->>'materialId', ''), kit_of(data->>'productId', to_day(data->>'date'))) as mat
    from receipts
  ), g as (
    select rc.inv, to_num(i.data->>'amount') - coalesce(sum(rc.s), 0) as rest,
      sum(rc.q) filter (where rc.s is null) as q, count(distinct rc.mat) filter (where rc.s is null) as mats
    from rc join invoices i on i.id = rc.inv and i.data->>'status' <> 'rejected'
    group by rc.inv, i.data->>'amount'
  )
  select rc.d, rc.mat, rc.q, 'in', rc.id,
    coalesce(rc.s / rc.q, case when g.mats = 1 and g.rest > 0 then g.rest / g.q end), rc.at
  from rc left join g on g.inv = rc.inv
  where rc.d is not null and rc.q > 0 and rc.mat is not null;

  insert into stock_prices (material_id, date, price)
  select material_id, date, sum(qty * price) / sum(qty) from stock_moves where price is not null group by 1, 2;

  -- Виготовлення: списання за техкартою; без техкарти — 1 комплект на 1 виріб.
  insert into stock_moves (date, material_id, qty, kind, doc_id, price, at)
  with p as (
    select x.id, coalesce(to_num(x.data->>'createdAt'), 0) as at, to_day(x.data->>'date') as d, to_num(x.data->>'qty') as q, it->>'productId' as pid
    from production x join orders o on o.id = x.data->>'orderId'
    cross join lateral jsonb_array_elements(coalesce(o.data->'items', '[]'::jsonb)) it
    where it->>'id' = x.data->>'itemId'
  ), l as (
    select p.*, coalesce(ln->>'materialId', 'kit:' || p.pid) as mat, case when c.id is null then 1 else to_num(ln->>'qty') end as norm
    from p left join cards c on c.id = card_at(p.pid, p.d)
    left join lateral jsonb_array_elements(coalesce(c.data->'lines', '[]'::jsonb)) ln on true
    where c.id is null or ln is not null
  )
  select d, mat, -q * norm, 'make', id, price_at(mat, d), at from l where d is not null and q > 0 and norm > 0;

  insert into prod_costs (production_id, materials, missing, card_id)
  select m.doc_id, sum(-m.qty * coalesce(m.price, 0)), bool_or(m.price is null),
    (select card_at(it->>'productId', to_day(x.data->>'date')) from production x join orders o on o.id = x.data->>'orderId'
      cross join lateral jsonb_array_elements(o.data->'items') it where x.id = m.doc_id and it->>'id' = x.data->>'itemId' limit 1)
  from stock_moves m where m.kind = 'make' group by m.doc_id;

  insert into stock_moves (date, material_id, qty, kind, doc_id, price, at)
  select to_day(data->>'date'), data->>'materialId', -to_num(data->>'qty'), 'scrap', id, price_at(data->>'materialId', to_day(data->>'date')), coalesce(to_num(data->>'createdAt'), 0)
  from stockdocs where data->>'kind' = 'scrap' and to_num(data->>'qty') > 0 and to_day(data->>'date') is not null and data->>'materialId' is not null;

  -- Інвентаризація: на момент запису залишок дорівнює порахованому. Враховується все за попередні дні
  -- і те, що того ж дня внесено раніше. Послідовно, від найдавнішої.
  for r in select id, data->>'materialId' as mat, to_day(data->>'date') as d, to_num(data->>'qty') as q, coalesce(to_num(data->>'createdAt'), 0) as at
    from stockdocs where data->>'kind' = 'count' and to_num(data->>'qty') >= 0 and to_day(data->>'date') is not null and data->>'materialId' is not null
    order by to_day(data->>'date'), to_num(data->>'createdAt') nulls first, id
  loop
    insert into stock_moves (date, material_id, qty, kind, doc_id, at)
    select r.d, r.mat, r.q - coalesce(sum(qty), 0), 'count', r.id, r.at from stock_moves
    where material_id = r.mat and (date < r.d or (date = r.d and at <= r.at));
  end loop;
end $$;

create or replace function stock_view() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'stock', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'qty', round(t.qty, 4), 'price', round(price_at(t.id, current_date), 4), 'counted', t.counted))
      from (select ids.id, coalesce(sum(m.qty), 0) as qty, max(m.date) filter (where m.kind = 'count') as counted
        from (select id from materials union select material_id from stock_moves) ids
        left join stock_moves m on m.material_id = ids.id group by ids.id) t), '[]'::jsonb),
    'costs', coalesce((select jsonb_object_agg(production_id, jsonb_build_object('m', round(materials, 4), 'miss', missing)) from prod_costs), '{}'::jsonb))
$$;

revoke all on function rebuild_stock() from public, anon, authenticated;
revoke all on function stock_view() from public, anon, authenticated;
revoke all on function card_at(text, date) from public, anon, authenticated;
revoke all on function kit_of(text, date) from public, anon, authenticated;
revoke all on function price_at(text, date) from public, anon, authenticated;
grant execute on function rebuild_stock(), stock_view(), card_at(text, date), kit_of(text, date), price_at(text, date) to service_role;

select rebuild_stock();
