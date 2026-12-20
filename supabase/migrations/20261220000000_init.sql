-- Облік виробництва: базова схема.
-- Уся робота з даними йде через edge-функцію api (service role), тому RLS увімкнено без політик:
-- напряму з браузера таблиці недоступні нікому.

create table if not exists staff (
  tg_id bigint primary key,
  name text not null default '',
  username text not null default '',
  role text not null default 'pending' check (role in ('owner','manager','store','worker','pending','blocked')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists sessions (
  token text primary key,
  tg_id bigint not null references staff(tg_id) on delete cascade,
  kind text not null default 'session' check (kind in ('login','session')),
  expires_at timestamptz not null
);

-- Документи зберігаються як JSON, у тому ж вигляді, що й у прототипі.
create table if not exists clients    (id text primary key, data jsonb not null, updated_at timestamptz not null default now(), updated_by bigint);
create table if not exists products   (id text primary key, data jsonb not null, updated_at timestamptz not null default now(), updated_by bigint);
create table if not exists orders     (id text primary key, data jsonb not null, updated_at timestamptz not null default now(), updated_by bigint);
create table if not exists production (id text primary key, data jsonb not null, updated_at timestamptz not null default now(), updated_by bigint);
create table if not exists shipments  (id text primary key, data jsonb not null, updated_at timestamptz not null default now(), updated_by bigint);

-- Журнал змін: хто, коли, що змінив (попередня версія зберігається).
create table if not exists audit (
  id bigserial primary key,
  at timestamptz not null default now(),
  tg_id bigint,
  tbl text not null,
  row_id text not null,
  action text not null,
  before jsonb,
  after jsonb
);
create index if not exists audit_row on audit (tbl, row_id);

alter table staff enable row level security;
alter table sessions enable row level security;
alter table clients enable row level security;
alter table products enable row level security;
alter table orders enable row level security;
alter table production enable row level security;
alter table shipments enable row level security;
alter table audit enable row level security;

insert into storage.buckets (id, name, public)
values ('docs', 'docs', false)
on conflict (id) do nothing;
