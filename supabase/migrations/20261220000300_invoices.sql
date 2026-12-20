-- Рахунки постачальників на оплату і роль «Бухгалтер».

create table if not exists invoices (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by bigint
);

-- Стан розмови з ботом: якого рахунку чекаємо суму, остання група фото.
create table if not exists bot_state (
  tg_id bigint primary key,
  invoice_id text,
  media_group text,
  updated_at timestamptz not null default now()
);

alter table invoices enable row level security;
alter table bot_state enable row level security;

alter table staff drop constraint if exists staff_role_check;
alter table staff add constraint staff_role_check
  check (role in ('owner','manager','store','worker','accountant','pending','blocked'));

grant all on table invoices, bot_state to service_role;
revoke all on table invoices, bot_state from anon, authenticated;

-- Атомарно додає файл до рахунку (альбом фото приходить кількома повідомленнями одночасно).
-- Повертає true, якщо рахунок щойно створено.
create or replace function append_invoice_file(p_id text, p_base jsonb, p_patch jsonb, p_file jsonb, p_by bigint)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare created boolean;
begin
  insert into invoices (id, data, updated_by)
  values (p_id, p_base || p_patch || jsonb_build_object('files', jsonb_build_array(p_file)), p_by)
  on conflict (id) do update
    set data = (invoices.data || p_patch) || jsonb_build_object('files', coalesce(invoices.data->'files', '[]'::jsonb) || p_file),
        updated_at = now(), updated_by = p_by
  returning (xmax = 0) into created;
  return created;
end;
$$;
revoke all on function append_invoice_file(text, jsonb, jsonb, jsonb, bigint) from public, anon, authenticated;
grant execute on function append_invoice_file(text, jsonb, jsonb, jsonb, bigint) to service_role;
