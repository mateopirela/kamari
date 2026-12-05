-- knowledge base files and page text
--
-- A document can now carry its file (kept in S3; the row holds the object key)
-- and the text read out of it, one row per page, so the knowledge base and the
-- repair agent can search what a manual says instead of only its title.

alter table public.docs add column s3_key text check (s3_key like 'docs/%');
alter table public.docs add column file_name text;
alter table public.docs add column page_count integer check (page_count >= 0);

-- The upload route inserts the row as the signed-in user, so the existing
-- insert policy (any member) still decides who may add.
grant insert (s3_key, file_name, page_count) on public.docs to authenticated;

create table public.doc_pages (
  doc_id  uuid not null references public.docs (id) on delete cascade,
  page    integer not null check (page >= 1),
  content text not null,
  tsv     tsvector generated always as (to_tsvector('english', content)) stored,
  primary key (doc_id, page)
);
create index doc_pages_tsv_idx on public.doc_pages using gin (tsv);

alter table public.doc_pages enable row level security;

-- doc_pages: members read and add. Rows go when their document is removed.
create policy "doc_pages_select_members" on public.doc_pages for select to authenticated
  using ((select private.my_role()) is not null);
create policy "doc_pages_insert_members" on public.doc_pages for insert to authenticated
  with check ((select private.my_role()) is not null);
grant select on public.doc_pages to authenticated;
grant insert (doc_id, page, content) on public.doc_pages to authenticated;

-- The pages that best match a question, best first. Any word may match (a
-- spoken question rarely has every word on one page). A word counts for more
-- the fewer pages contain it, so "magnetron" outweighs "oven"; pages of
-- documents in the repair's own equipment category rank higher, and pages
-- with almost no text (section dividers) rank lower. Runs as the caller, so
-- row level security decides what it can return.
create function public.search_doc_pages(
  question text,
  equipment_category text default null,
  max_results integer default 6
) returns table (doc_id uuid, page integer, content text, rank real)
  language sql stable set search_path = ''
  as $$
    with words as (
      select to_tsquery('simple', quote_literal(w.word)) as query
      from unnest(tsvector_to_array(to_tsvector('english', left(question, 2000)))) as w(word)
    ),
    total as (
      select greatest(count(*), 1)::float8 as pages from public.doc_pages
    ),
    weighted as (
      select w.query,
             ln(1 + t.pages / greatest(
               (select count(*) from public.doc_pages p where p.tsv @@ w.query), 1)) as weight
      from words w cross join total t
    ),
    scored as (
      -- ts_rank grows with how often the word is on the page.
      select p.doc_id, p.page, sum(w.weight * (1 + 10 * ts_rank(p.tsv, w.query))) as score
      from weighted w
      join public.doc_pages p on p.tsv @@ w.query
      group by p.doc_id, p.page
    )
    select s.doc_id, s.page, p.content,
           (s.score
             * case when d.category = equipment_category then 1.5 else 1 end
             * least(1, length(p.content) / 300.0))::real as rank
    from scored s
    join public.doc_pages p on p.doc_id = s.doc_id and p.page = s.page
    join public.docs d on d.id = s.doc_id
    order by rank desc, s.doc_id, s.page
    limit least(greatest(max_results, 1), 20)
  $$;
revoke execute on function public.search_doc_pages(text, text, integer) from public, anon;
grant execute on function public.search_doc_pages(text, text, integer) to authenticated;
