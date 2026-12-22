-- Прихід за неоплаченим рахунком і часткове постачання: ціна з позиції рахунку.
create or replace function rebuild_stock() returns void language plpgsql security definer set search_path = public as $$
declare r record;
begin
  perform pg_advisory_xact_lock(740021);
  -- Умови потрібні: Supabase забороняє delete без where у запитах через API.
  delete from stock_moves where id is not null; delete from stock_prices where material_id is not null; delete from prod_costs where production_id is not null;

  -- Прихід. Ціна по черзі: сума цієї поставки; ціна позиції рахунку; залишок суми рахунку, якщо решта
  -- приходів одного матеріалу. Поки за рахунком отримано лише частину, залишок на неї не відносимо.
  insert into stock_moves (date, material_id, qty, kind, doc_id, price, at)
  with rc as (
    select id, to_day(data->>'date') as d, to_num(data->>'qty') as q, nullif(to_num(data->>'sum'), 0) as s,
      nullif(data->>'invoiceId', '') as inv, coalesce(to_num(data->>'createdAt'), 0) as at,
      coalesce(nullif(data->>'materialId', ''), kit_of(data->>'productId', to_day(data->>'date'))) as mat
    from receipts where to_num(data->>'qty') > 0 and to_day(data->>'date') is not null
  ), lp as (
    select i.id as inv,
      case when l->>'ref' like 'm:%' then substr(l->>'ref', 3) else kit_of(substr(l->>'ref', 3), current_date) end as mat,
      sum(to_num(l->>'sum')) / sum(to_num(l->>'qty')) as price
    from invoices i cross join lateral jsonb_array_elements(coalesce(i.data->'lines', '[]'::jsonb)) l
    where i.data->>'status' <> 'rejected' and coalesce(l->>'ref', '') <> '' and to_num(l->>'qty') > 0 and to_num(l->>'sum') > 0
    group by 1, 2
  ), k as (
    select rc.*, coalesce(rc.s / rc.q, lp.price) as known from rc left join lp on lp.inv = rc.inv and lp.mat = rc.mat
  ), g as (
    select k.inv, to_num(i.data->>'amount') - coalesce(sum(k.known * k.q), 0) as rest,
      sum(k.q) filter (where k.known is null) as q, count(distinct k.mat) filter (where k.known is null) as mats
    from k join invoices i on i.id = k.inv and i.data->>'status' <> 'rejected' and coalesce(i.data->>'goods', '') <> 'part'
    group by k.inv, i.data->>'amount'
  )
  select k.d, k.mat, k.q, 'in', k.id,
    coalesce(k.known, case when g.mats = 1 and g.rest > 0 then g.rest / g.q end), k.at
  from k left join g on g.inv = k.inv
  where k.mat is not null;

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

select rebuild_stock();
