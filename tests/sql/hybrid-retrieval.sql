\set ON_ERROR_STOP on
-- Disposable pgvector database only. Minimal auth/docs fixture, real migration.
do $$ begin create role anon; exception when duplicate_object then null; end $$;
do $$ begin create role authenticated; exception when duplicate_object then null; end $$;
do $$ begin create role service_role bypassrls; exception when duplicate_object then null; end $$;
create table public.docs (
  id uuid primary key, title text not null, category text not null
);
alter table public.docs enable row level security;
create policy docs_test_visibility on public.docs for select to authenticated
  using (current_setting('test.member', true) = 'yes' and title <> 'Hidden');
grant select on public.docs to authenticated;
grant all on public.docs to service_role;
\ir /migrations/20261206100000_hybrid_manual_retrieval.sql

create function public.test_assert(ok boolean, message text) returns void
  language plpgsql as $$ begin
    if ok is distinct from true then raise exception 'Assertion failed: %', message; end if;
  end $$;
create function public.test_vector(first real) returns public.vector
  language sql immutable as $$
    select (array[first] || array_fill(0::real, array[1023]))::public.vector
  $$;

insert into public.docs values
  ('00000000-0000-0000-0000-000000000001', 'Manual', 'Oven'),
  ('00000000-0000-0000-0000-000000000002', 'Wrong model', 'Oven'),
  ('00000000-0000-0000-0000-000000000003', 'Hidden', 'Oven');
insert into public.doc_indexes (
  id, doc_id, fingerprint, document_hash, embedding_model, dimensions,
  chunking_version, manual_key, brand, models, doc_kind, expected_chunks
) select id, id, 'v1', 'hash', 'voyage-4-large', 1024, 'manual-sections-v1',
  'TEST', 'Test', case when title = 'Wrong model' then array['X10'] else array['X1'] end,
  'service', case when title = 'Manual' then 2 else 1 end
  from public.docs;
insert into public.doc_sections
  select id, 0, array['Manual', 'Diagnostics'],
    '[{"page":4,"text":"Disconnect power. Inspect the probe.","page_label":"1-1"}]'::jsonb
  from public.doc_indexes;
insert into public.doc_chunks (index_id, ordinal, section_ordinal, content, codes, embedding)
  select id, 0, 0, 'E24 probe circuit fault', array['E24'], public.test_vector(-1)
  from public.doc_indexes;
insert into public.doc_chunks (index_id, ordinal, section_ordinal, content, codes, embedding)
  values ('00000000-0000-0000-0000-000000000001', 1, 0,
    'Temperature sensor harness inspection', '{}', public.test_vector(1));
set role service_role;
select public.publish_doc_index(id) from public.doc_indexes;
reset role;

-- A partially-written replacement must not disturb the published version.
insert into public.doc_indexes (
  id, doc_id, fingerprint, document_hash, embedding_model, dimensions,
  chunking_version, expected_chunks
) values (
  '00000000-0000-0000-0000-000000000004',
  '00000000-0000-0000-0000-000000000001', 'v2', 'new-hash',
  'voyage-4-large', 1024, 'manual-sections-v1', 1
);
set role service_role;
do $$ begin
  begin
    perform public.publish_doc_index('00000000-0000-0000-0000-000000000004');
    raise exception 'Expected incomplete-index failure';
  exception when raise_exception then
    if sqlerrm <> 'incomplete document index' then raise; end if;
  end;
end $$;
reset role;
select public.test_assert(
  (select active from public.doc_indexes where fingerprint = 'v1'
    and doc_id = '00000000-0000-0000-0000-000000000001'),
  'failed publish retains old version'
);

set role authenticated;
set test.member = 'yes';
select public.test_assert(
  (select count(*) = 2 from public.doc_indexes), 'only visible active indexes are readable'
);
select public.test_assert(
  (select count(*) = 1 from public.search_doc_chunks(
    question => 'probe unknownword', equipment_model => 'X1', equipment_brand => 'Test'
  )), 'OR lexical retrieval works without vectors and excludes wrong/hidden manuals'
);
select public.test_assert(
  (select count(*) = 2 from public.search_doc_chunks(
    question => 'no_overlap', query_embedding => public.test_vector(1),
    equipment_model => 'X-1', equipment_brand => 'test'
  )), 'semantic-only matches survive normalization and equipment filtering'
);
select public.test_assert(
  (select ordinal = 1 from public.search_doc_chunks(
    question => 'no_overlap', query_embedding => public.test_vector(1),
    equipment_model => 'X1', equipment_brand => 'Test', max_results => 1
  )), 'real cosine similarity ranks aligned vector first'
);
select public.test_assert(
  (select ordinal = 0 from public.search_doc_chunks(
    question => 'E24', query_embedding => public.test_vector(1),
    equipment_model => 'X1', query_codes => array['E24'], max_results => 1
  )), 'exact error code outranks an unrelated semantic neighbor after fusion'
);
select public.test_assert(
  (select count(*) = 0 from public.search_doc_chunks(question => 'probe', model_name => 'different')),
  'embedding model versions cannot mix'
);
select public.test_assert(
  (select count(*) = 0 from public.search_doc_chunks(question => 'probe', chunk_version => 'different')),
  'chunking versions cannot mix'
);
select public.test_assert(
  (select pages->0->>'page_label' = '1-1'
    from public.search_doc_chunks(question => 'E24', equipment_model => 'X1', max_results => 1)),
  'parent context retains page labels'
);
select public.test_assert(
  not has_function_privilege('authenticated', 'public.publish_doc_index(uuid)', 'execute'),
  'members cannot forge/publish verified equipment coverage'
);
select public.test_assert(
  not has_table_privilege('authenticated', 'public.doc_chunks', 'insert'),
  'members cannot forge chunk vectors'
);
set test.member = 'no';
select public.test_assert(
  (select count(*) = 0 from public.search_doc_chunks(
    question => 'E24', query_embedding => public.test_vector(1)
  )), 'nonmembers cannot retrieve child OR parent content'
);
select public.test_assert(
  not has_function_privilege('anon',
    'public.search_doc_chunks(text,public.vector,text,text,text,text,text,text[],integer)', 'execute'),
  'anonymous callers cannot search'
);
reset role;

-- Complete the replacement and verify atomic activation/old-version cleanup.
insert into public.doc_sections values
  ('00000000-0000-0000-0000-000000000004', 0, array['New'],
    '[{"page":5,"text":"Replacement procedure","page_label":null}]');
insert into public.doc_chunks (index_id, ordinal, section_ordinal, content, codes, embedding)
  values ('00000000-0000-0000-0000-000000000004', 0, 0,
    'Replacement procedure', '{}', public.test_vector(1));
set role service_role;
select public.publish_doc_index('00000000-0000-0000-0000-000000000004');
reset role;
select public.test_assert(
  (select count(*) = 1 from public.doc_indexes
    where doc_id = '00000000-0000-0000-0000-000000000001' and active),
  'exactly one replacement version is active'
);
select public.test_assert(
  not exists (select 1 from public.doc_chunks
    where index_id = '00000000-0000-0000-0000-000000000001'),
  'retired version children are removed'
);
delete from public.docs where id = '00000000-0000-0000-0000-000000000001';
select public.test_assert(
  not exists (select 1 from public.doc_sections
    where index_id = '00000000-0000-0000-0000-000000000004'),
  'document deletion cascades through sections and chunks'
);
\echo 'Hybrid SQL integration assertions passed.'
