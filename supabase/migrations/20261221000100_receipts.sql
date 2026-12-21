-- Прихід напівфабрикатів (комплектів деталей) від субпідрядника.
create table if not exists receipts (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by bigint
);
alter table receipts enable row level security;
grant all on table receipts to service_role;
revoke all on table receipts from anon, authenticated;
