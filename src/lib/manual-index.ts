/** Server/script-only index writer. Never use service credentials for retrieval. */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { BackendClient } from "@aws-amplifygen3/backend-client-js";
import { chunkManual, CHUNK_VERSION, DIMENSIONS, EMBEDDING_MODEL, normalizeCode } from "./manual-chunks.ts";
import { embedTexts, voyageConfigured } from "./voyage.ts";

export type KnowledgeDb = Pick<BackendClient, "from" | "rpc">;
export const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const hybridEnabled = () => process.env.HYBRID_RETRIEVAL_ENABLED === "1";

export interface VerifiedManual {
  manual_key: string; brand: string; models: string[];
  doc_kind: "service" | "service_parts" | "owner";
}

/** A name/title is NOT proof of coverage. Only exact bytes of an approved PDF
 * may inherit the curated equipment catalog's verified brand/models.
 */
export function verifiedManual(bytes: Uint8Array, filename: string): VerifiedManual | null {
  const project = process.env.TECHNICIAN_PROJECT || path.join(process.cwd(), "agents/technician");
  const root = path.resolve(process.env.TECHNICIAN_MANUALS || path.join(process.cwd(), "manuals"));
  const catalogPath = process.env.TECHNICIAN_CATALOG || path.join(project, "src/technician/catalog.json");
  try {
    const catalog = JSON.parse(readFileSync(catalogPath, "utf8")) as (VerifiedManual & { filename: string })[];
    const entry = catalog.find((e) => e.filename === filename);
    if (!entry) return null;
    const local = path.resolve(root, entry.filename);
    if (!local.startsWith(root + path.sep) || hash(bytes) !== hash(readFileSync(local))) return null;
    return {
      manual_key: entry.manual_key, brand: entry.brand,
      models: entry.models.map(normalizeCode), doc_kind: entry.doc_kind,
    };
  } catch {
    return null;
  }
}

export interface IndexInput {
  id: string; title: string; pages: string[]; documentHash: string;
  verified?: VerifiedManual | null;
}

export async function indexDocument(db: KnowledgeDb, input: IndexInput): Promise<{
  status: "indexed" | "unchanged" | "disabled" | "empty"; chunks: number;
}> {
  if (!hybridEnabled() || !voyageConfigured()) return { status: "disabled", chunks: 0 };
  const { sections, chunks } = chunkManual(input.pages, input.title);
  if (!chunks.length) return { status: "empty", chunks: 0 };
  if (chunks.length > 4000) throw new Error("manual_chunk_limit");
  const fingerprint = hash(JSON.stringify([
    input.documentHash, hash(JSON.stringify(input.pages)), input.title,
    input.verified ?? null, CHUNK_VERSION, EMBEDDING_MODEL, DIMENSIONS,
  ]));
  const existing = await db.from("doc_indexes").select("id, active")
    .eq("doc_id", input.id).eq("fingerprint", fingerprint).maybeSingle();
  if (existing.error) throw new Error("index_read_failed");
  if (existing.data?.active) return { status: "unchanged", chunks: chunks.length };
  // A crashed writer's lease expires after an hour. Do not steal a live build.
  if (existing.data) {
    const stale = await db.from("doc_indexes").delete().eq("id", existing.data.id)
      .eq("active", false).lt("created_at", new Date(Date.now() - 3600000).toISOString())
      .select("id");
    if (stale.error || !stale.data?.length) throw new Error("index_build_in_progress");
  }
  const id = randomUUID();
  const added = await db.from("doc_indexes").insert({
    id, doc_id: input.id, fingerprint, document_hash: input.documentHash,
    embedding_model: EMBEDDING_MODEL, dimensions: DIMENSIONS, chunking_version: CHUNK_VERSION,
    manual_key: input.verified?.manual_key ?? null, brand: input.verified?.brand ?? null,
    models: input.verified?.models ?? [], doc_kind: input.verified?.doc_kind ?? null,
    expected_chunks: chunks.length,
  });
  if (added.error) throw new Error("index_stage_failed");
  const deadline = Date.now() + 120000;
  try {
    for (let i = 0; i < sections.length; i += 25) {
      const saved = await db.from("doc_sections").insert(
        sections.slice(i, i + 25).map((s) => ({ ...s, index_id: id })),
      );
      if (saved.error) throw new Error("section_write_failed");
    }
    for (let i = 0; i < chunks.length; i += 16) {
      if (Date.now() >= deadline) throw new Error("index_deadline");
      const batch = chunks.slice(i, i + 16);
      const vectors = await embedTexts(batch.map((c) => c.content), "document");
      const saved = await db.from("doc_chunks").insert(batch.map((c, j) => ({
        ...c, index_id: id, embedding: JSON.stringify(vectors[j]),
      })));
      if (saved.error) throw new Error("chunk_write_failed");
    }
    const published = await db.rpc("publish_doc_index", { target_index: id });
    if (published.error) throw new Error("index_publish_failed");
    return { status: "indexed", chunks: chunks.length };
  } catch (error) {
    // If a publish response was lost, never delete the now-active index.
    await db.from("doc_indexes").delete().eq("id", id).eq("active", false);
    throw error;
  }
}
