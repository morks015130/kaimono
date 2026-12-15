-- みんなの買い物リスト (kaimono): a shared shopping list that works without signing in.
-- Anyone holding a list's link (its long random id) can read and change that list, through the
-- `kaimono` Edge Function only. RLS is on with no policies, so the anon key reaches none of it.

create table if not exists public.kaimono_lists (
  id         text        primary key,            -- 24 random base62 chars, the secret in the link
  rev        bigint      not null default 0,     -- bumped on every change; clients poll it
  created_at timestamptz not null default now(),
  touched_at timestamptz not null default now()
);

create table if not exists public.kaimono_items (
  list_id    text        not null references public.kaimono_lists(id) on delete cascade,
  id         text        not null,
  data       jsonb       not null,
  updated_at timestamptz not null default now(),
  primary key (list_id, id)
);

create table if not exists public.kaimono_members (
  list_id    text        not null references public.kaimono_lists(id) on delete cascade,
  id         text        not null,
  name       text        not null,
  at         bigint      not null,
  primary key (list_id, id)
);

alter table public.kaimono_lists   enable row level security;
alter table public.kaimono_items   enable row level security;
alter table public.kaimono_members enable row level security;

-- Every change to a list's items or members bumps its rev, so a poll can answer "nothing new"
create or replace function public.kaimono_bump() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update kaimono_lists set rev = rev + 1, touched_at = now()
  where id = coalesce(new.list_id, old.list_id);
  return null;
end;
$$;

drop trigger if exists kaimono_items_bump on public.kaimono_items;
create trigger kaimono_items_bump after insert or update or delete on public.kaimono_items
  for each row execute function public.kaimono_bump();
drop trigger if exists kaimono_members_bump on public.kaimono_members;
create trigger kaimono_members_bump after insert or update or delete on public.kaimono_members
  for each row execute function public.kaimono_bump();

revoke all on function public.kaimono_bump() from public, anon, authenticated;

-- Daily counters for the Edge Function's limits (AI calls, writes, new lists). `key` names what is
-- counted ("ai:all", "ai:ip:<address>", ...); `day` is the UTC date. Rows older than 30 days
-- can be deleted at any time.
create table if not exists public.kaimono_usage (
  key   text    not null,
  day   date    not null default (now() at time zone 'utc')::date,
  count integer not null default 0,
  primary key (key, day)
);
alter table public.kaimono_usage enable row level security;

-- Counts one use and says whether it is still within the limit
create or replace function public.kaimono_quota(p_key text, p_limit integer) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  current_count integer;
begin
  insert into kaimono_usage (key, day, count)
  values (p_key, (now() at time zone 'utc')::date, 1)
  on conflict (key, day) do update set count = kaimono_usage.count + 1
  returning count into current_count;
  return current_count <= p_limit;
end;
$$;

revoke all on function public.kaimono_quota(text, integer) from public, anon, authenticated;
grant execute on function public.kaimono_quota(text, integer) to service_role;

-- New projects don't grant table access to service_role by default: the Edge Function needs it
grant usage on schema public to service_role;
grant select, insert, update, delete on public.kaimono_lists, public.kaimono_items, public.kaimono_members, public.kaimono_usage to service_role;

notify pgrst, 'reload schema';
