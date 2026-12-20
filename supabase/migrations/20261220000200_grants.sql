-- Нові проєкти Supabase не видають прав на нові таблиці автоматично.
-- Доступ має лише серверна роль (service_role); браузер напряму таблиць не бачить.
grant usage on schema public to service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;
revoke all on all tables in schema public from anon, authenticated;
