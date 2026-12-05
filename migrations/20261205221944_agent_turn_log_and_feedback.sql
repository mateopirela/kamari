-- agent turn log and feedback
--
-- One row per call to the repair agent, written by /api/agent as the signed-in
-- technician: exactly what the model was sent, what it answered, what it cost
-- and how the technician rated the answer. chat_messages stays the transcript
-- the app shows; this is the record kept for evaluating and training the agent.

create table public.agent_turns (
  id            uuid primary key default gen_random_uuid(),
  -- Kept when the repair is deleted: the turn carries its own snapshot.
  repair_id     text references public.repairs (id) on delete set null,
  created_at    timestamptz not null default now(),
  -- Who asked. Set by defaults, never sent by the client.
  user_id       text default auth.uid(),
  actor         text not null default private.my_name(),
  technician_id uuid default private.my_technician_id(),

  -- What the technician said, and how many photos came with it (the photos
  -- themselves are on the chat message and the repair).
  question      text not null default '',
  image_count   integer not null default 0 check (image_count >= 0),

  -- What the model was given.
  model         text not null,
  system_sha    text not null,            -- sha256 of the system prompt in use
  repair        jsonb not null,           -- the repair as it stood at this turn
  messages      jsonb not null,           -- the messages sent, photos replaced by a marker
  sources       jsonb not null default '[]', -- [{id, title, pages: [n]}] retrieved documents

  -- What came back. reply is null when the call failed; error_code says why.
  reply         text,
  stop_reason   text,
  error_code    text,
  input_tokens  integer,
  output_tokens integer,
  cache_read_tokens integer,
  latency_ms    integer,

  -- The technician's verdict: 1 helpful, -1 not helpful.
  rating        smallint check (rating in (-1, 1)),
  rated_at      timestamptz
);
create index agent_turns_repair_idx on public.agent_turns (repair_id, created_at);
create index agent_turns_user_idx on public.agent_turns (user_id);
create index agent_turns_created_idx on public.agent_turns (created_at desc);

-- Stamps when a rating was given or changed, so the client can't set it.
create function private.stamp_agent_turn_rating() returns trigger
  language plpgsql set search_path = ''
  as $$
  begin
    if new.rating is distinct from old.rating then
      new.rated_at := case when new.rating is null then null else now() end;
    end if;
    return new;
  end
  $$;
create trigger agent_turns_stamp_rating before update on public.agent_turns
  for each row execute function private.stamp_agent_turn_rating();

alter table public.agent_turns enable row level security;

-- agent_turns: members read and append; only the person who asked can rate.
-- There is no delete policy: the log is append-only.
create policy "agent_turns_select_members" on public.agent_turns for select to authenticated
  using ((select private.my_role()) is not null);
create policy "agent_turns_insert_members" on public.agent_turns for insert to authenticated
  with check ((select private.my_role()) is not null);
create policy "agent_turns_rate_own" on public.agent_turns for update to authenticated
  using ((select private.my_role()) is not null and user_id = (select auth.uid()))
  with check ((select private.my_role()) is not null and user_id = (select auth.uid()));
grant select on public.agent_turns to authenticated;
grant insert (repair_id, question, image_count, model, system_sha, repair, messages, sources,
              reply, stop_reason, error_code, input_tokens, output_tokens,
              cache_read_tokens, latency_ms)
  on public.agent_turns to authenticated;
grant update (rating) on public.agent_turns to authenticated;

-- Ties the agent's reply in the transcript to the turn that produced it.
alter table public.chat_messages
  add column turn_id uuid references public.agent_turns (id) on delete set null;
create index chat_messages_turn_idx on public.chat_messages (turn_id);
grant insert (turn_id) on public.chat_messages to authenticated;
