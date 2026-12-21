-- Гроші (лише власник): рух коштів, рахунки клієнту, налаштування.
create table if not exists money    (id text primary key, data jsonb not null, updated_at timestamptz not null default now(), updated_by bigint);
create table if not exists billing  (id text primary key, data jsonb not null, updated_at timestamptz not null default now(), updated_by bigint);
create table if not exists settings (id text primary key, data jsonb not null, updated_at timestamptz not null default now(), updated_by bigint);
alter table money enable row level security;
alter table billing enable row level security;
alter table settings enable row level security;
grant all on table money, billing, settings to service_role;
revoke all on table money, billing, settings from anon, authenticated;
