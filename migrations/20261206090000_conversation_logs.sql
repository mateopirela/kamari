-- conversation logs
--
-- One row per finished repair conversation, turned into the diagnostic
-- conversation format used by the evals (eval-data/schema/
-- diagnostic-conversation.schema.json). Written by /api/conversation-log when a
-- repair is marked done, or by scripts/log-conversations.mjs; read back out with
-- scripts/export-conversation-logs.mjs. Nothing else reads or writes this table.

create table public.conversation_logs (
  id            uuid primary key default gen_random_uuid(),
  -- Kept when the repair is deleted: the record carries the conversation.
  repair_id     text references public.repairs (id) on delete set null,
  created_at    timestamptz not null default now(),
  -- Who triggered it. Set by defaults, never sent by the client; null when
  -- written by the script with an AWS login.
  user_id       text default auth.uid(),
  actor         text default private.my_name(),

  log_id        text not null,             -- the record's own id, also its file name
  schema_version integer not null default 1,
  machine       text not null,             -- as in manuals/index.json
  manual        text not null,             -- repo-relative path of the manual
  model         text not null,             -- the model that filled in the record
  chat_count    integer not null check (chat_count >= 0), -- chat messages it was made from
  record        jsonb not null             -- the diagnostic conversation itself
);
create index conversation_logs_repair_idx on public.conversation_logs (repair_id, created_at desc);
create index conversation_logs_created_idx on public.conversation_logs (created_at desc);
create index conversation_logs_machine_idx on public.conversation_logs (machine);

alter table public.conversation_logs enable row level security;

-- conversation_logs: members read and append. No update or delete policy: a
-- repair reopened and finished again gets a new row, and the newest one wins.
create policy "conversation_logs_select_members" on public.conversation_logs for select to authenticated
  using ((select private.my_role()) is not null);
create policy "conversation_logs_insert_members" on public.conversation_logs for insert to authenticated
  with check ((select private.my_role()) is not null);
grant select on public.conversation_logs to authenticated;
grant insert (repair_id, log_id, schema_version, machine, manual, model, chat_count, record)
  on public.conversation_logs to authenticated;
