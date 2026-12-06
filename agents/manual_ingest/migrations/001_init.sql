CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE documents (
  id               bigserial PRIMARY KEY,
  sha256           text UNIQUE NOT NULL,
  path             text NOT NULL,
  manual_key       text NOT NULL,
  brand_code       text NOT NULL,
  brand            text,
  doc_kind         text CHECK (doc_kind IN ('service', 'service_parts', 'owner')),
  kind_family      text NOT NULL CHECK (kind_family IN ('service', 'owner')),
  language         text,
  source_url       text,
  metadata_source  text,
  superseded_by    bigint REFERENCES documents,
  page_count       int,
  status           text NOT NULL CHECK (status IN (
                     'queued', 'parsing', 'ocr', 'chunking', 'embedding', 'publishing',
                     'indexed', 'superseded', 'failed', 'skipped')),
  error            text,
  attempts         int NOT NULL DEFAULT 0,
  pipeline_version int NOT NULL,
  embed_model      text,
  active_version   int,
  lease_until      timestamptz,
  ingested_at      timestamptz,
  created_at       timestamptz DEFAULT now(),
  updated_at       timestamptz DEFAULT now()
);

CREATE TABLE brand_codes (
  code        text PRIMARY KEY,
  name        text NOT NULL,
  status      text NOT NULL CHECK (status IN ('confirmed', 'pending')),
  first_seen  timestamptz DEFAULT now()
);

INSERT INTO brand_codes (code, name, status) VALUES
  ('FM', 'Frymaster', 'confirmed'),
  ('HOS', 'Hoshizaki', 'confirmed'),
  ('ICE', 'Ice-O-Matic', 'confirmed'),
  ('MCHF', 'Merrychef', 'confirmed'),
  ('TBC', 'TurboChef', 'confirmed');

CREATE TABLE document_models (
  document_id bigint REFERENCES documents ON DELETE CASCADE,
  model       text NOT NULL,
  model_norm  text NOT NULL,
  series      text,
  source      text NOT NULL CHECK (source IN ('sidecar', 'filename', 'cover')),
  PRIMARY KEY (document_id, model_norm)
);

CREATE UNIQUE INDEX one_active_per_key ON documents (manual_key, kind_family)
  WHERE status = 'indexed';

CREATE TABLE chunks (
  id            bigserial PRIMARY KEY,
  document_id   bigint REFERENCES documents ON DELETE CASCADE,
  version       int NOT NULL,
  ordinal       int NOT NULL,
  page_start    int,
  page_end      int,
  page_label    text,
  section_path  text[],
  chunk_type    text,
  codes         text[],
  text          text NOT NULL,
  tsv           tsvector GENERATED ALWAYS AS (to_tsvector('english', text)) STORED,
  embedding     halfvec(3072) NOT NULL,
  UNIQUE (document_id, version, ordinal)
);

CREATE INDEX chunks_embedding_hnsw ON chunks USING hnsw (embedding halfvec_cosine_ops);
CREATE INDEX chunks_tsv_gin ON chunks USING gin (tsv);
CREATE INDEX chunks_codes_gin ON chunks USING gin (codes);
