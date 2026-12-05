-- create kamari schema
--
-- Access model: the app is invite-only. A signed-in user is a member when their
-- verified email is in public.owners (role "owner") or public.technicians
-- (role "technician"). Everyone else sees nothing. Roles live in tables, never
-- in token claims.

-- ---------------------------------------------------------------------------
-- People and company
-- ---------------------------------------------------------------------------

create table public.owners (
  email      text primary key check (email = lower(email)),
  user_id    text,
  created_at timestamptz not null default now()
);

create table public.technicians (
  id           uuid primary key default gen_random_uuid(),
  name         text not null,
  email        text unique check (email = lower(email)),
  role         text not null default 'Technician',
  specialties  text[] not null default '{}',
  availability text not null default 'available'
               check (availability in ('available', 'busy', 'off')),
  capacity     integer not null default 4 check (capacity between 1 and 50),
  color        text not null default 'bg-sky-100 text-sky-700',
  created_at   timestamptz not null default now()
);

-- One row: the company profile.
create table public.company (
  id         boolean primary key default true check (id),
  name       text not null,
  owner_name text not null
);
insert into public.company (name, owner_name) values ('Kamari Repair Co.', 'Owner');

-- ---------------------------------------------------------------------------
-- Who is calling
-- ---------------------------------------------------------------------------

-- Lives outside public so the Data API does not serve it at /rest/rpc.
create schema private;

-- The caller's email, only when the sign-in method proved they own it.
create function private.my_email() returns text
  language sql stable set search_path = ''
  as $$
    select case
      when coalesce((auth.jwt() ->> 'email_verified')::boolean, false)
      then lower(auth.email())
    end
  $$;

-- Definer functions: policies on owners/technicians call these, and a policy
-- that reads its own table would recurse. Each returns only facts about the caller.
create function private.my_role() returns text
  language sql stable security definer set search_path = ''
  as $$
    select case
      when exists (select 1 from public.owners o where o.email = private.my_email()) then 'owner'
      when exists (select 1 from public.technicians t where t.email = private.my_email()) then 'technician'
    end
  $$;

create function private.my_technician_id() returns uuid
  language sql stable security definer set search_path = ''
  as $$ select t.id from public.technicians t where t.email = private.my_email() $$;

-- Display name recorded on history entries and documents. Set by column
-- defaults, never sent by the client, so it cannot be forged.
create function private.my_name() returns text
  language sql stable security definer set search_path = ''
  as $$
    select coalesce(
      (select t.name from public.technicians t where t.email = private.my_email()),
      (select c.owner_name from public.company c
        where exists (select 1 from public.owners o where o.email = private.my_email())),
      private.my_email(),
      'Unknown'
    )
  $$;

grant usage on schema private to authenticated;
grant execute on function private.my_email() to authenticated;
grant execute on function private.my_role() to authenticated;
grant execute on function private.my_technician_id() to authenticated;
grant execute on function private.my_name() to authenticated;

-- ---------------------------------------------------------------------------
-- Repairs and everything attached to them
-- ---------------------------------------------------------------------------

create sequence public.repair_number_seq start 1001;

create table public.repairs (
  id            text primary key default ('RP-' || nextval('public.repair_number_seq')),
  device        text not null,
  category      text not null,
  customer      text not null,
  issue         text not null,
  priority      text not null default 'medium'
                check (priority in ('low', 'medium', 'high', 'urgent')),
  status        text not null default 'assigned'
                check (status in ('assigned', 'in_progress', 'waiting_parts', 'done')),
  technician_id uuid references public.technicians (id) on delete set null,
  due_date      date not null,
  created_at    date not null default current_date
);
create index repairs_technician_idx on public.repairs (technician_id);

create table public.repair_photos (
  id          uuid primary key default gen_random_uuid(),
  repair_id   text not null references public.repairs (id) on delete cascade,
  data_url    text not null,
  uploaded_by text default auth.uid(),
  created_at  timestamptz not null default now()
);
create index repair_photos_repair_idx on public.repair_photos (repair_id);

-- Append-only audit trail: there are no update or delete policies.
create table public.events (
  id        uuid primary key default gen_random_uuid(),
  repair_id text not null references public.repairs (id) on delete cascade,
  at        timestamptz not null default now(),
  actor     text not null default private.my_name(),
  user_id   text default auth.uid(),
  type      text not null check (type in (
              'created', 'assigned', 'unassigned', 'status', 'priority',
              'due', 'issue', 'photo', 'agent', 'note')),
  text      text not null,
  minutes   integer check (minutes is null or minutes between 1 and 1440)
);
create index events_repair_idx on public.events (repair_id);
create index events_at_idx on public.events (at desc);

create table public.docs (
  id       uuid primary key default gen_random_uuid(),
  title    text not null,
  kind     text not null check (kind in ('manual', 'schematic', 'repair_note')),
  category text not null,
  source   text not null default private.my_name(),
  content  text,
  added_at date not null default current_date
);

create table public.chat_messages (
  id         uuid primary key default gen_random_uuid(),
  repair_id  text not null references public.repairs (id) on delete cascade,
  role       text not null check (role in ('user', 'agent')),
  text       text not null default '',
  images     jsonb not null default '[]',
  sources    jsonb not null default '[]',
  user_id    text default auth.uid(),
  created_at timestamptz not null default now()
);
create index chat_messages_repair_idx on public.chat_messages (repair_id, created_at);

-- ---------------------------------------------------------------------------
-- Row level security
-- ---------------------------------------------------------------------------

alter table public.owners        enable row level security;
alter table public.technicians   enable row level security;
alter table public.company       enable row level security;
alter table public.repairs       enable row level security;
alter table public.repair_photos enable row level security;
alter table public.events        enable row level security;
alter table public.docs          enable row level security;
alter table public.chat_messages enable row level security;

-- owners: members can see who the owners are. No writes through the API;
-- the first owner is created by public.claim_workspace().
create policy "owners_select_members" on public.owners for select to authenticated
  using ((select private.my_role()) is not null);
grant select on public.owners to authenticated;

-- technicians: members read, the owner manages.
create policy "technicians_select_members" on public.technicians for select to authenticated
  using ((select private.my_role()) is not null);
create policy "technicians_insert_owner" on public.technicians for insert to authenticated
  with check ((select private.my_role()) = 'owner');
create policy "technicians_update_owner" on public.technicians for update to authenticated
  using ((select private.my_role()) = 'owner')
  with check ((select private.my_role()) = 'owner');
create policy "technicians_delete_owner" on public.technicians for delete to authenticated
  using ((select private.my_role()) = 'owner');
grant select, delete on public.technicians to authenticated;
grant insert (name, email, role, specialties, availability, capacity, color),
      update (name, email, role, specialties, availability, capacity, color)
  on public.technicians to authenticated;

-- company: members read, the owner edits.
create policy "company_select_members" on public.company for select to authenticated
  using ((select private.my_role()) is not null);
create policy "company_update_owner" on public.company for update to authenticated
  using ((select private.my_role()) = 'owner')
  with check ((select private.my_role()) = 'owner');
grant select on public.company to authenticated;
grant update (name, owner_name) on public.company to authenticated;

-- repairs: members read. The owner creates and changes any repair; a
-- technician changes only repairs assigned to them and cannot hand one off.
create policy "repairs_select_members" on public.repairs for select to authenticated
  using ((select private.my_role()) is not null);
create policy "repairs_insert_owner" on public.repairs for insert to authenticated
  with check ((select private.my_role()) = 'owner');
create policy "repairs_update_owner_or_assignee" on public.repairs for update to authenticated
  using ((select private.my_role()) = 'owner'
         or technician_id = (select private.my_technician_id()))
  with check ((select private.my_role()) = 'owner'
              or technician_id = (select private.my_technician_id()));
grant select on public.repairs to authenticated;
grant insert (device, category, customer, issue, priority, status, technician_id, due_date),
      update (device, category, customer, issue, priority, status, technician_id, due_date)
  on public.repairs to authenticated;
grant usage on sequence public.repair_number_seq to authenticated;

-- repair_photos: members read; the owner or the assigned technician adds;
-- only the owner removes.
create policy "photos_select_members" on public.repair_photos for select to authenticated
  using ((select private.my_role()) is not null);
create policy "photos_insert_owner_or_assignee" on public.repair_photos for insert to authenticated
  with check (
    (select private.my_role()) = 'owner'
    or exists (select 1 from public.repairs r
                where r.id = repair_id
                  and r.technician_id = (select private.my_technician_id()))
  );
create policy "photos_delete_owner" on public.repair_photos for delete to authenticated
  using ((select private.my_role()) = 'owner');
grant select, delete on public.repair_photos to authenticated;
grant insert (repair_id, data_url) on public.repair_photos to authenticated;

-- events: members read and append. actor, user_id and at come from defaults.
create policy "events_select_members" on public.events for select to authenticated
  using ((select private.my_role()) is not null);
create policy "events_insert_members" on public.events for insert to authenticated
  with check ((select private.my_role()) is not null);
grant select on public.events to authenticated;
grant insert (repair_id, type, text, minutes) on public.events to authenticated;

-- docs: members read and add; the owner removes.
create policy "docs_select_members" on public.docs for select to authenticated
  using ((select private.my_role()) is not null);
create policy "docs_insert_members" on public.docs for insert to authenticated
  with check ((select private.my_role()) is not null);
create policy "docs_delete_owner" on public.docs for delete to authenticated
  using ((select private.my_role()) = 'owner');
grant select, delete on public.docs to authenticated;
grant insert (title, kind, category, content) on public.docs to authenticated;

-- chat_messages: members read and append.
create policy "chat_select_members" on public.chat_messages for select to authenticated
  using ((select private.my_role()) is not null);
create policy "chat_insert_members" on public.chat_messages for insert to authenticated
  with check ((select private.my_role()) is not null);
grant select on public.chat_messages to authenticated;
grant insert (repair_id, role, text, images, sources) on public.chat_messages to authenticated;

-- ---------------------------------------------------------------------------
-- Functions the app calls (/rest/rpc)
-- ---------------------------------------------------------------------------

-- Tells a signed-in user who they are to this workspace. Returns only facts
-- about the caller, plus whether the workspace already has an owner.
create function public.whoami() returns jsonb
  language sql stable security definer set search_path = ''
  as $$
    select jsonb_build_object(
      'email', private.my_email(),
      'role', private.my_role(),
      'technician_id', private.my_technician_id(),
      'workspace_claimed', exists (select 1 from public.owners)
    )
  $$;
revoke execute on function public.whoami() from public, anon;
grant execute on function public.whoami() to authenticated;

-- First-run setup: the first verified user to call this becomes the owner.
-- After that it always returns false.
create function public.claim_workspace(owner_name text) returns boolean
  language plpgsql security definer set search_path = ''
  as $$
  begin
    if private.my_email() is null then
      return false;
    end if;
    lock table public.owners in exclusive mode;
    if exists (select 1 from public.owners) then
      return false;
    end if;
    insert into public.owners (email, user_id) values (private.my_email(), auth.uid());
    update public.company c
       set owner_name = coalesce(nullif(trim(claim_workspace.owner_name), ''), c.owner_name)
     where c.id;
    return true;
  end
  $$;
revoke execute on function public.claim_workspace(text) from public, anon;
grant execute on function public.claim_workspace(text) to authenticated;
