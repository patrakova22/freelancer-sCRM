-- CRM для фрилансера · схема данных для Supabase
-- Запустить целиком: Supabase → SQL Editor → New query → Run.
-- Повторный запуск безопасен. Если в проекте уже есть таблицы прошлой версии,
-- скрипт добавит новые поля и обновит функции, не удаляя данные.

-- ─────────────────────────────────────────────────────────────
-- 1. Таблицы
-- ─────────────────────────────────────────────────────────────

create table if not exists public.clients (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name        text not null check (char_length(btrim(name)) between 1 and 80),
  contact     text check (char_length(contact) <= 120),
  source      text not null default 'other'
              check (source in ('exchange', 'chat', 'referral', 'other')),
  note        text check (char_length(note) <= 500),
  is_demo     boolean not null default false,   -- пометка учебной записи (ставится в Table Editor)
  created_at  timestamptz not null default now()
);
-- Кто платит: физлицо или компания/ИП. Нужно для расчёта налога самозанятого (4% / 6%).
alter table public.clients add column if not exists kind text not null default 'person';
alter table public.clients drop constraint if exists clients_kind_check;
alter table public.clients add constraint clients_kind_check check (kind in ('person', 'company'));

create table if not exists public.orders (
  id            uuid primary key default gen_random_uuid(),
  owner_id      uuid not null default auth.uid() references auth.users (id) on delete cascade,
  client_id     uuid not null references public.clients (id) on delete cascade,
  request_id    uuid not null,                    -- защита от повторной отправки формы
  title         text not null check (char_length(btrim(title)) between 1 and 120),
  amount        integer not null check (amount between 1 and 99999999),  -- рубли
  due_date      date not null,                    -- срок сдачи работы
  payment_date  date not null,                    -- ожидаемая дата оплаты
  note          text check (char_length(note) <= 500),
  delivered_at  timestamptz,                      -- когда отмечено «Работа сдана»
  delivered_on  date,                             -- та же отметка, дата по часам пользователя
  paid_at       timestamptz,                      -- когда отмечено «Оплата пришла»
  paid_on       date,
  is_demo       boolean not null default false,
  created_at    timestamptz not null default now(),
  unique (owner_id, request_id)
);
-- Этап до начала работы: переговоры или в работе.
alter table public.orders add column if not exists status text not null default 'active';
alter table public.orders drop constraint if exists orders_status_check;
alter table public.orders add constraint orders_status_check check (status in ('negotiation', 'active'));
-- Вложения к договорённостям: ссылки и файлы (файлы лежат в Storage, здесь — путь и имя).
alter table public.orders add column if not exists attachments jsonb not null default '[]'::jsonb;
alter table public.orders drop constraint if exists orders_attachments_check;
alter table public.orders add constraint orders_attachments_check
  check (jsonb_typeof(attachments) = 'array' and jsonb_array_length(attachments) <= 20);
alter table public.orders add column if not exists updated_at timestamptz not null default now();
-- Переговоры не могут иметь фактические отметки. NOT VALID сохраняет старые
-- противоречивые записи, но проверяет каждую новую и изменяемую строку.
alter table public.orders drop constraint if exists orders_stage_marks_check;
-- Переносим источник клиента только для заказов без собственного источника.
alter table public.orders add column if not exists source text;
update public.orders o set source = c.source
from public.clients c where o.client_id = c.id and o.owner_id = c.owner_id and o.source is null;
update public.orders set source = 'other' where source is null;
alter table public.orders alter column source set default 'other';
alter table public.orders alter column source set not null;
alter table public.orders drop constraint if exists orders_source_check;
alter table public.orders add constraint orders_source_check check (source in ('exchange', 'chat', 'referral', 'other'));
alter table public.orders add constraint orders_stage_marks_check check (
  status <> 'negotiation' or (
    delivered_at is null and delivered_on is null and paid_at is null and paid_on is null
  )
) not valid;

create table if not exists public.events (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  order_id    uuid references public.orders (id) on delete cascade,
  client_id   uuid references public.clients (id) on delete cascade,
  type        text not null,
  local_day   date not null,                      -- день действия по часам пользователя
  is_demo     boolean not null default false,
  created_at  timestamptz not null default now()
);
alter table public.events add column if not exists order_title text;
alter table public.events drop constraint if exists events_type_check;
alter table public.events add constraint events_type_check check (type in (
  'app_opened', 'client_created', 'order_created', 'order_updated', 'order_started',
  'order_delivered', 'delivery_unmarked', 'payment_marked', 'payment_unmarked', 'order_deleted'));

-- Одно событие «Заказ создан» на заказ. Отметки можно снимать и ставить заново,
-- поэтому для них дубли предотвращает условие «ещё не отмечено» в функциях ниже.
drop index if exists public.events_one_per_order;
create unique index if not exists events_one_created_per_order
  on public.events (order_id) where type = 'order_created';
create unique index if not exists events_one_open_per_day
  on public.events (owner_id, local_day) where type = 'app_opened';

create index if not exists orders_owner_idx  on public.orders  (owner_id, payment_date);
create index if not exists clients_owner_idx on public.clients (owner_id);
create index if not exists events_owner_idx  on public.events  (owner_id, created_at);

-- ─────────────────────────────────────────────────────────────
-- 2. Права доступа (RLS): каждый видит и меняет только свои строки
-- ─────────────────────────────────────────────────────────────

alter table public.clients enable row level security;
alter table public.orders  enable row level security;
alter table public.events  enable row level security;

drop policy if exists clients_select on public.clients;
drop policy if exists clients_insert on public.clients;
drop policy if exists clients_update on public.clients;
create policy clients_select on public.clients for select to authenticated using (owner_id = auth.uid());
create policy clients_insert on public.clients for insert to authenticated with check (owner_id = auth.uid());
create policy clients_update on public.clients for update to authenticated
  using (owner_id = auth.uid()) with check (owner_id = auth.uid());

alter table public.orders add column if not exists deleted_at timestamptz;

drop policy if exists orders_select on public.orders;
drop policy if exists orders_insert on public.orders;
drop policy if exists orders_update on public.orders;
create policy orders_select on public.orders for select to authenticated using (owner_id = auth.uid() and deleted_at is null);
-- Заказ можно привязать только к своему клиенту — и при создании, и при редактировании.
create policy orders_insert on public.orders for insert to authenticated
  with check (owner_id = auth.uid()
    and exists (select 1 from public.clients c where c.id = client_id and c.owner_id = auth.uid()));
create policy orders_update on public.orders for update to authenticated
  using (owner_id = auth.uid() and deleted_at is null)
  with check (owner_id = auth.uid() and deleted_at is null
    and exists (select 1 from public.clients c where c.id = client_id and c.owner_id = auth.uid()));

drop policy if exists events_select on public.events;
drop policy if exists events_insert on public.events;
create policy events_select on public.events for select to authenticated using (owner_id = auth.uid());
create policy events_insert on public.events for insert to authenticated
  with check (owner_id = auth.uid() and type <> 'order_deleted'
    and (client_id is null or exists (select 1 from public.clients c where c.id = client_id and c.owner_id = auth.uid()))
    and (order_id is null or exists (select 1 from public.orders o where o.id = order_id and o.owner_id = auth.uid())));
-- Политик на удаление нет: журнал событий и записи из приложения не удаляются.

-- ─────────────────────────────────────────────────────────────
-- 3. Хранилище файлов: приватная корзина, папка = id владельца
-- ─────────────────────────────────────────────────────────────

insert into storage.buckets (id, name, public, file_size_limit)
values ('attachments', 'attachments', false, 10485760)   -- до 10 МБ на файл
on conflict (id) do update
  set public = excluded.public, file_size_limit = excluded.file_size_limit;

drop policy if exists attachments_select on storage.objects;
drop policy if exists attachments_insert on storage.objects;
drop policy if exists attachments_update on storage.objects;
drop policy if exists attachments_delete on storage.objects;
create policy attachments_select on storage.objects for select to authenticated
  using (bucket_id = 'attachments' and (storage.foldername(name))[1] = auth.uid()::text);
create policy attachments_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'attachments' and (storage.foldername(name))[1] = auth.uid()::text);
create policy attachments_update on storage.objects for update to authenticated
  using (bucket_id = 'attachments' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'attachments' and (storage.foldername(name))[1] = auth.uid()::text);
create policy attachments_delete on storage.objects for delete to authenticated
  using (bucket_id = 'attachments' and (storage.foldername(name))[1] = auth.uid()::text);

-- ─────────────────────────────────────────────────────────────
-- 4. Действия приложения. Функции выполняются с правами пользователя
--    (security invoker), поэтому правила RLS действуют и внутри них.
-- ─────────────────────────────────────────────────────────────

-- Функции прошлой версии с другими параметрами
drop function if exists public.create_order(uuid, uuid, text, integer, date, date, text, date);
drop function if exists public.create_order(uuid, uuid, text, integer, date, date, text, text, jsonb, date);
drop function if exists public.update_order(uuid, uuid, text, integer, date, date, text, text, jsonb, boolean, boolean, date);
drop function if exists public.mark_order_paid(uuid, date);
drop function if exists public.mark_order_delivered(uuid, date);

-- Создать заказ. Повтор с тем же request_id возвращает уже созданный заказ.
create or replace function public.create_order(
  p_request_id uuid, p_client_id uuid, p_title text, p_amount integer,
  p_due_date date, p_payment_date date, p_note text, p_status text,
  p_attachments jsonb, p_local_day date, p_source text default null
) returns public.orders
language plpgsql security invoker set search_path = public as $$
declare
  v_order public.orders;
begin
  insert into public.orders (request_id, client_id, title, amount, due_date, payment_date, note, status, attachments, source)
  values (p_request_id, p_client_id, btrim(p_title), p_amount, p_due_date, p_payment_date,
          nullif(btrim(p_note), ''), coalesce(p_status, 'active'), coalesce(p_attachments, '[]'::jsonb),
          coalesce(p_source, (select source from public.clients where id = p_client_id and owner_id = auth.uid()), 'other'))
  on conflict (owner_id, request_id) do nothing
  returning * into v_order;

  if v_order.id is null then
    select * into v_order from public.orders where owner_id = auth.uid() and request_id = p_request_id;
    return v_order;
  end if;

  insert into public.events (order_id, client_id, type, local_day)
  values (v_order.id, v_order.client_id, 'order_created', p_local_day)
  on conflict do nothing;
  return v_order;
end $$;

-- Изменить заказ. p_delivered / p_paid: true — отметить, false — снять отметку, null — не менять.
create or replace function public.update_order(
  p_order_id uuid, p_client_id uuid, p_title text, p_amount integer,
  p_due_date date, p_payment_date date, p_note text, p_status text,
  p_attachments jsonb, p_delivered boolean, p_paid boolean, p_local_day date, p_source text default null
) returns public.orders
language plpgsql security invoker set search_path = public as $$
declare
  v_old public.orders;
  v_new public.orders;
  v_deliver boolean;
  v_pay boolean;
begin
  select * into v_old from public.orders where id = p_order_id and owner_id = auth.uid() for update;
  if v_old.id is null then raise exception 'order_not_found'; end if;

  v_deliver := coalesce(p_delivered, v_old.delivered_at is not null);
  v_pay     := coalesce(p_paid,      v_old.paid_at is not null);
  if coalesce(p_status, v_old.status) = 'negotiation' and (v_deliver or v_pay) then
    raise exception 'stage_conflict';
  end if;

  update public.orders set
    client_id    = p_client_id,
    source       = coalesce(p_source, v_old.source),
    title        = btrim(p_title),
    amount       = p_amount,
    due_date     = p_due_date,
    payment_date = p_payment_date,
    note         = nullif(btrim(p_note), ''),
    status       = coalesce(p_status, v_old.status),
    attachments  = coalesce(p_attachments, v_old.attachments),
    delivered_at = case when not v_deliver then null when v_old.delivered_at is null then now() else v_old.delivered_at end,
    delivered_on = case when not v_deliver then null when v_old.delivered_at is null then p_local_day else v_old.delivered_on end,
    paid_at      = case when not v_pay then null when v_old.paid_at is null then now() else v_old.paid_at end,
    paid_on      = case when not v_pay then null when v_old.paid_at is null then p_local_day else v_old.paid_on end,
    updated_at   = now()
  where id = p_order_id
  returning * into v_new;

  insert into public.events (order_id, client_id, type, local_day, is_demo)
  values (v_new.id, v_new.client_id, 'order_updated', p_local_day, v_new.is_demo);
  if v_old.status = 'negotiation' and v_new.status = 'active' then
    insert into public.events (order_id, client_id, type, local_day, is_demo) values (v_new.id, v_new.client_id, 'order_started', p_local_day, v_new.is_demo);
  end if;
  if (v_old.delivered_at is null) <> (v_new.delivered_at is null) then
    insert into public.events (order_id, client_id, type, local_day, is_demo)
    values (v_new.id, v_new.client_id, case when v_new.delivered_at is null then 'delivery_unmarked' else 'order_delivered' end, p_local_day, v_new.is_demo);
  end if;
  if (v_old.paid_at is null) <> (v_new.paid_at is null) then
    insert into public.events (order_id, client_id, type, local_day, is_demo)
    values (v_new.id, v_new.client_id, case when v_new.paid_at is null then 'payment_unmarked' else 'payment_marked' end, p_local_day, v_new.is_demo);
  end if;
  return v_new;
end $$;

-- Быстрая отметка из карточки: 'started' — договорились, 'delivered' — работа сдана, 'paid' — оплата пришла.
-- Повторное нажатие ничего не меняет и не пишет второе событие.
create or replace function public.mark_order(p_order_id uuid, p_kind text, p_local_day date)
returns public.orders
language plpgsql security invoker set search_path = public as $$
declare
  v_order public.orders;
  v_type text;
begin
  -- Проверка этапа и изменение выполняются под одной блокировкой строки.
  select * into v_order from public.orders where id = p_order_id and owner_id = auth.uid() for update;
  if v_order.id is null then raise exception 'order_not_found'; end if;
  if p_kind is null or p_kind not in ('started', 'delivered', 'paid') then
    raise exception 'unknown_kind';
  end if;

  -- Уже выполненное действие остаётся безопасным повтором, без нового события.
  if (p_kind = 'paid' and v_order.paid_at is not null)
    or (p_kind = 'delivered' and v_order.delivered_at is not null)
    or (p_kind = 'started' and (v_order.status <> 'negotiation'
      or v_order.delivered_at is not null or v_order.paid_at is not null)) then
    return v_order;
  end if;

  if (p_kind = 'paid' and v_order.delivered_at is null)
    or (p_kind = 'delivered' and v_order.status = 'negotiation' and v_order.paid_at is null) then
    raise exception 'stage_conflict';
  end if;

  -- У старых противоречивых записей этап определяется фактическими отметками,
  -- как в интерфейсе. При следующем допустимом действии нормализуем status.
  if p_kind = 'paid' then
    update public.orders set status = 'active', paid_at = now(), paid_on = p_local_day, updated_at = now()
    where id = p_order_id and owner_id = auth.uid() returning * into v_order;
    v_type := 'payment_marked';
  elsif p_kind = 'delivered' then
    update public.orders set status = 'active', delivered_at = now(), delivered_on = p_local_day, updated_at = now()
    where id = p_order_id and owner_id = auth.uid() returning * into v_order;
    v_type := 'order_delivered';
  else
    update public.orders set status = 'active', updated_at = now()
    where id = p_order_id and owner_id = auth.uid() returning * into v_order;
    v_type := 'order_started';
  end if;

  insert into public.events (order_id, client_id, type, local_day, is_demo)
  values (v_order.id, v_order.client_id, v_type, p_local_day, v_order.is_demo);
  return v_order;
end $$;

-- Записать открытие приложения не чаще раза в день.
create or replace function public.log_app_open(p_local_day date)
returns void
language sql security invoker set search_path = public as $$
  insert into public.events (type, local_day) values ('app_opened', p_local_day)
  on conflict (owner_id, local_day) where type = 'app_opened' do nothing;
$$;

grant execute on function public.create_order(uuid, uuid, text, integer, date, date, text, text, jsonb, date, text) to authenticated;
grant execute on function public.update_order(uuid, uuid, text, integer, date, date, text, text, jsonb, boolean, boolean, date, text) to authenticated;
grant execute on function public.mark_order(uuid, text, date) to authenticated;
grant execute on function public.log_app_open(date) to authenticated;

grant select, insert, update on table public.clients, public.orders to authenticated;
grant select, insert on table public.events to authenticated;
