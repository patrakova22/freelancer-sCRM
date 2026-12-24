-- Утренняя сводка в Telegram. Применять после schema.sql и order-deletion.sql.
-- Таблицей пользуется только Edge Function telegram-digest (роль service_role).
begin;

create table if not exists public.telegram_digest_subscriptions (
  owner_id     uuid primary key references auth.users(id) on delete cascade,
  chat_id      bigint not null unique check (chat_id > 0),  -- личный чат с ботом = Telegram ID пользователя
  enabled      boolean not null default true,
  last_sent_on date,                                         -- защита от повторной отправки в тот же день
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

alter table public.telegram_digest_subscriptions enable row level security;
revoke all on public.telegram_digest_subscriptions from public, anon, authenticated;
grant select, insert, update, delete on public.telegram_digest_subscriptions to service_role;

commit;

-- ─────────────────────────────────────────────────────────────────────────────
-- Расписание (выполнить один раз в SQL Editor после установки функции).
-- 1. Database → Extensions: включить pg_cron и pg_net.
-- 2. Сохранить адрес функции и секрет запуска в Vault (секрет тот же, что DIGEST_CRON_SECRET):
--
-- select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/telegram-digest', 'digest_url');
-- select vault.create_secret('<DIGEST_CRON_SECRET>', 'digest_cron_secret');
--
-- 3. Запуск каждый день в 06:00 UTC = 09:00 по Москве:
--
-- select cron.schedule('pocket-crm-daily-digest', '0 6 * * *', $$
--   select net.http_post(
--     url := (select decrypted_secret from vault.decrypted_secrets where name = 'digest_url'),
--     headers := jsonb_build_object('Content-Type', 'application/json',
--       'x-digest-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'digest_cron_secret')),
--     body := '{"action":"run"}'::jsonb
--   );
-- $$);
--
-- Остановить рассылку: select cron.unschedule('pocket-crm-daily-digest');
