-- Apply after schema.sql and google-calendar.sql.
begin;

alter table public.orders add column if not exists deleted_at timestamptz;
create table if not exists public.google_calendar_order_locks (
  order_id uuid primary key references public.orders(id) on delete cascade,
  lease uuid not null,
  expires_at timestamptz not null
);
alter table public.google_calendar_order_locks enable row level security;
revoke all on public.google_calendar_order_locks from public, anon, authenticated;
alter table public.events add column if not exists order_title text;
alter table public.events drop constraint if exists events_type_check;
alter table public.events add constraint events_type_check check (type in (
  'app_opened', 'client_created', 'order_created', 'order_updated', 'order_started',
  'order_delivered', 'delivery_unmarked', 'payment_marked', 'payment_unmarked', 'order_deleted'));

alter policy orders_select on public.orders using (owner_id = auth.uid() and deleted_at is null);
alter policy orders_update on public.orders
  using (owner_id = auth.uid() and deleted_at is null)
  with check (owner_id = auth.uid() and deleted_at is null
    and exists (select 1 from public.clients c where c.id = client_id and c.owner_id = auth.uid()));

alter policy events_insert on public.events
  with check (owner_id = auth.uid() and type <> 'order_deleted'
    and (client_id is null or exists (select 1 from public.clients c where c.id = client_id and c.owner_id = auth.uid()))
    and (order_id is null or exists (select 1 from public.orders o where o.id = order_id and o.owner_id = auth.uid())));

-- Serialize Calendar writes and deletion. The short lease can recover after a worker crash.
create or replace function public.calendar_order_operation(
  p_owner uuid, p_order uuid, p_lease uuid, p_action text, p_day date default null
)
returns table (status text)
language plpgsql security definer set search_path = '' as $$
declare
  v_order public.orders%rowtype;
  v_lock public.google_calendar_order_locks%rowtype;
begin
  if p_lease is null or p_owner is null or p_order is null then
    raise exception 'invalid_order';
  end if;

  select * into v_order from public.orders
  where id = p_order and owner_id = p_owner and deleted_at is null
  for update;
  if not found then return query select 'missing'::text; return; end if;

  select * into v_lock from public.google_calendar_order_locks where order_id = p_order;
  if p_action = 'acquire' then
    if v_lock.expires_at > now() then
      return query select 'busy'::text; return;
    end if;
    insert into public.google_calendar_order_locks (order_id, lease, expires_at)
    values (p_order, p_lease, now() + interval '3 minutes')
    on conflict (order_id) do update set lease = excluded.lease, expires_at = excluded.expires_at;
    return query select 'acquired'::text;
  elsif v_lock.lease is distinct from p_lease then
    return query select 'busy'::text;
  elsif p_action = 'release' then
    delete from public.google_calendar_order_locks where order_id = p_order;
    return query select 'released'::text;
  elsif p_action = 'delete' and p_day is not null and v_lock.expires_at > now() then
    update public.events set order_title = v_order.title
    where order_id = p_order and owner_id = p_owner and order_title is null;
    insert into public.events (owner_id, order_id, order_title, client_id, type, local_day, is_demo)
    values (p_owner, p_order, v_order.title, v_order.client_id, 'order_deleted', p_day, v_order.is_demo);
    update public.orders set deleted_at = now() where id = p_order;
    delete from public.google_calendar_order_locks where order_id = p_order;
    return query select 'deleted'::text;
  else
    raise exception 'invalid_order_operation';
  end if;
end;
$$;

revoke all on function public.calendar_order_operation(uuid, uuid, uuid, text, date)
  from public, anon, authenticated;
grant execute on function public.calendar_order_operation(uuid, uuid, uuid, text, date) to service_role;
notify pgrst, 'reload schema';
commit;
