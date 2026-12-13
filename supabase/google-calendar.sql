-- Apply after the CRM schema. Only the Edge Function's service role can use these tables.
begin;

create table if not exists public.google_calendar_connections (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  version uuid not null default gen_random_uuid(),
  google_subject text,
  google_email text,
  refresh_secret text,
  state text not null default 'disconnected'
    check (state in ('connected', 'disconnected', 'revoked')),
  check (state <> 'connected' or (google_subject is not null and refresh_secret is not null)),
  check (state = 'connected' or refresh_secret is null)
);

create table if not exists public.google_calendar_oauth (
  owner_id uuid primary key references public.google_calendar_connections(owner_id) on delete cascade,
  state_hash text not null unique,
  browser_hash text not null,
  connection_version uuid not null,
  pkce_secret text not null,
  expires_at timestamptz not null,
  result text not null default 'waiting' check (result in ('waiting', 'ready', 'denied')),
  code_secret text
);

create table if not exists public.google_calendar_events (
  owner_id uuid not null references auth.users(id) on delete cascade,
  google_subject text not null,
  order_id uuid not null references public.orders(id) on delete cascade,
  event_id text not null,
  due_date date,
  event_url text,
  sync_token uuid,
  sync_until timestamptz,
  primary key (owner_id, google_subject, order_id)
);
alter table public.google_calendar_events add column if not exists sync_token uuid,
  add column if not exists sync_until timestamptz;
create index if not exists google_calendar_events_order_idx on public.google_calendar_events(order_id);

alter table public.google_calendar_connections enable row level security;
alter table public.google_calendar_oauth enable row level security;
alter table public.google_calendar_events enable row level security;

revoke all on public.google_calendar_connections, public.google_calendar_oauth, public.google_calendar_events
  from public, anon, authenticated;
grant select, insert, update, delete on public.google_calendar_connections, public.google_calendar_oauth,
  public.google_calendar_events to service_role;

commit;
