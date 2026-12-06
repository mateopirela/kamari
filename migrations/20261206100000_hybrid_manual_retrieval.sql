-- Run on a pgvector-capable backend. Index writes are server/service-role only;
-- search runs as the caller, including every parent-context read.
create extension if not exists vector with schema public;

create table public.doc_indexes (
  id uuid primary key,
  doc_id uuid not null references public.docs(id) on delete cascade,
  fingerprint text not null,
  document_hash text not null,
  embedding_model text not null,
  dimensions integer not null check (dimensions = 1024),
  chunking_version text not null,
  manual_key text,
  brand text,
  models text[] not null default '{}',
  doc_kind text check (doc_kind in ('service', 'service_parts', 'owner')),
  expected_chunks integer not null check (expected_chunks between 1 and 4000),
  active boolean not null default false,
  created_at timestamptz not null default now(),
  unique (doc_id, fingerprint)
);
create unique index doc_indexes_one_active on public.doc_indexes(doc_id) where active;

create table public.doc_sections (
  index_id uuid not null references public.doc_indexes(id) on delete cascade,
  ordinal integer not null check (ordinal >= 0),
  section_path text[] not null,
  -- Exact source text per physical PDF page, never invented page numbers.
  pages jsonb not null check (jsonb_typeof(pages) = 'array'),
  primary key (index_id, ordinal)
);

create table public.doc_chunks (
  index_id uuid not null,
  ordinal integer not null check (ordinal >= 0),
  section_ordinal integer not null,
  content text not null check (length(content) between 1 and 16000),
  codes text[] not null default '{}',
  embedding public.vector(1024) not null,
  tsv tsvector generated always as (to_tsvector('english', content)) stored,
  primary key (index_id, ordinal),
  foreign key (index_id, section_ordinal)
    references public.doc_sections(index_id, ordinal) on delete cascade
);
create index doc_chunks_tsv_idx on public.doc_chunks using gin(tsv);
create index doc_chunks_codes_idx on public.doc_chunks using gin(codes);
-- Exact cosine search is deliberate for the small corpus: filtering before
-- ranking must not lose recall to approximate-index post-filtering.

alter table public.doc_indexes enable row level security;
alter table public.doc_sections enable row level security;
alter table public.doc_chunks enable row level security;
create policy doc_indexes_read on public.doc_indexes for select to authenticated
  using (active and exists (select 1 from public.docs d where d.id = doc_id));
create policy doc_sections_read on public.doc_sections for select to authenticated
  using (exists (select 1 from public.doc_indexes i where i.id = index_id));
create policy doc_chunks_read on public.doc_chunks for select to authenticated
  using (exists (select 1 from public.doc_indexes i where i.id = index_id));
grant select on public.doc_indexes, public.doc_sections, public.doc_chunks to authenticated;
grant all on public.doc_indexes, public.doc_sections, public.doc_chunks to service_role;

-- Staging inserts happen in small batches. Only a complete version can replace
-- the active one; a failed transaction leaves the previous version untouched.
create function public.publish_doc_index(target_index uuid) returns void
  language plpgsql set search_path = ''
  as $$
  declare candidate public.doc_indexes; current_created timestamptz;
  begin
    select * into strict candidate from public.doc_indexes where id = target_index;
    perform 1 from public.docs where id = candidate.doc_id for update;
    if candidate.active then return; end if;
    if (select count(*) from public.doc_chunks where index_id = target_index)
       <> candidate.expected_chunks then
      raise exception 'incomplete document index';
    end if;
    select created_at into current_created from public.doc_indexes
      where doc_id = candidate.doc_id and active;
    if current_created > candidate.created_at then
      raise exception 'newer index already published';
    end if;
    update public.doc_indexes set active = false
      where doc_id = candidate.doc_id and active;
    update public.doc_indexes set active = true where id = target_index;
    delete from public.doc_indexes
      where doc_id = candidate.doc_id and id <> target_index
        and created_at <= candidate.created_at;
  end
  $$;
revoke all on function public.publish_doc_index(uuid) from public, anon, authenticated;
grant execute on function public.publish_doc_index(uuid) to service_role;

create function public.search_doc_chunks(
  question text,
  query_embedding public.vector(1024) default null,
  model_name text default 'voyage-4-large',
  chunk_version text default 'manual-sections-v1',
  equipment_model text default null,
  equipment_brand text default null,
  equipment_category text default null,
  query_codes text[] default '{}',
  max_results integer default 15
) returns table (
  index_id uuid, ordinal integer, doc_id uuid, section_ordinal integer,
  content text, section_path text[], pages jsonb, score double precision,
  document_hash text, manual_key text, brand text, models text[], doc_kind text
)
  language sql stable set search_path = ''
  as $$
  with scope as materialized (
    select c.*, i.doc_id, i.document_hash, i.manual_key, i.brand, i.models, i.doc_kind,
           s.section_path, s.pages, d.category,
           (select string_agg(quote_literal(w), ' | ')
            from unnest(tsvector_to_array(to_tsvector('english', left(question, 2000)))) w) terms
    from public.doc_chunks c
    join public.doc_indexes i on i.id = c.index_id and i.active
    join public.doc_sections s on s.index_id = c.index_id and s.ordinal = c.section_ordinal
    join public.docs d on d.id = i.doc_id
    where i.embedding_model = model_name and i.chunking_version = chunk_version
      and i.dimensions = 1024
      and (equipment_model is null or
           upper(regexp_replace(equipment_model, '[^a-zA-Z0-9]', '', 'g')) = any(i.models))
      and (equipment_brand is null or
           upper(regexp_replace(i.brand, '[^a-zA-Z0-9]', '', 'g')) =
           upper(regexp_replace(equipment_brand, '[^a-zA-Z0-9]', '', 'g')))
  ), lexical as (
    select index_id, ordinal, row_number() over (
      order by ts_rank(tsv, to_tsquery('english', terms)) *
        case when category = equipment_category then 1.5 else 1 end desc, index_id, ordinal
    ) r from scope where terms is not null and tsv @@ to_tsquery('english', terms)
    order by r limit 60
  ), semantic as (
    select index_id, ordinal, row_number() over (
      order by embedding operator(public.<=>) query_embedding, index_id, ordinal
    ) r from scope where query_embedding is not null
    order by r limit 60
  ), exact_codes as (
    select index_id, ordinal, row_number() over (order by index_id, ordinal) r
    from scope where codes && query_codes
    order by r limit 60
  ), fused as (
    select index_id, ordinal, sum(weight / (60.0 + r)) score
    from (
      select *, 1.0 weight from lexical
      union all select *, 1.0 weight from semantic
      union all select *, 2.0 weight from exact_codes
    ) rankings group by index_id, ordinal
  )
  select s.index_id, s.ordinal, s.doc_id, s.section_ordinal,
         s.content, s.section_path, s.pages, f.score,
         s.document_hash, s.manual_key, s.brand, s.models, s.doc_kind
  from fused f join scope s using (index_id, ordinal)
  order by f.score desc, s.index_id, s.ordinal
  limit least(greatest(max_results, 1), 15)
  $$;
revoke all on function public.search_doc_chunks(text, public.vector, text, text, text, text, text, text[], integer)
  from public, anon;
grant execute on function public.search_doc_chunks(text, public.vector, text, text, text, text, text, text[], integer)
  to authenticated, service_role;
