/** Server-only, caller-scoped retrieval for BOTH answer paths. */
import type { KnowledgeDb } from "./manual-index.ts";
import { hybridEnabled } from "./manual-index.ts";
import { CHUNK_VERSION, EMBEDDING_MODEL, extractCodes, normalizeCode, type SourcePage } from "./manual-chunks.ts";
import { embedTexts, rerankTexts, voyageConfigured } from "./voyage.ts";

export interface ManualEvidence {
  evidence_id: string; document_id: string; document_hash: string; index_version: string;
  manual_key: string; title: string; brand: string; models: string[];
  doc_kind: "service" | "service_parts" | "owner"; match_level: "covers_model";
  pdf_page: number; page_label: string | null; document_url: string; text: string;
}

interface Hit {
  index_id: string; ordinal: number; doc_id: string; section_ordinal: number;
  content: string; pages: SourcePage[]; document_hash: string; manual_key: string | null;
  brand: string | null; models: string[]; doc_kind: ManualEvidence["doc_kind"] | null;
}
export interface Retrieval {
  excerpts: Record<string, { page: number; text: string }[]>;
  evidence: ManualEvidence[];
  mode: "hybrid" | "fused" | "lexical" | "legacy" | "unavailable";
}
interface SearchInput {
  query: string; category: string;
  equipment: { modelNumber: string; brand: string } | null;
  docs: { id: string; title: string }[];
  /** Rollout/evaluation baseline; no HTTP request controls this strategy. */
  strategy?: "hybrid" | "lexical";
}

/** Parent expansion retains separate physical pages and never clips a procedure
 * to fill the context budget. Repeated sections/pages are coalesced.
 */
function expand(hits: Hit[], input: SearchInput, mode: Retrieval["mode"]): Retrieval {
  const result: Retrieval = { excerpts: {}, evidence: [], mode };
  const byId = new Map(input.docs.map((d) => [d.id, d]));
  const selected = new Map<string, {
    hit: Hit; page: SourcePage; segments: { ordinal: number; text: string }[];
  }>();
  const seenSections = new Set<string>();
  let chars = 0;
  for (const hit of hits) {
    const sectionId = `${hit.index_id}:${hit.section_ordinal}`;
    if (seenSections.has(sectionId) || !byId.has(hit.doc_id)) continue;
    if (input.equipment && (!hit.models.includes(normalizeCode(input.equipment.modelNumber)) ||
      normalizeCode(hit.brand ?? "") !== normalizeCode(input.equipment.brand))) continue;
    seenSections.add(sectionId);
    if (hit.pages.some((p) => !Number.isInteger(p.page) || p.page < 1 || !p.text.trim())) continue;
    let sectionChars = 0;
    const newPages = new Set<string>();
    for (const page of hit.pages) {
      const key = `${hit.doc_id}:${page.page}`;
      const prior = selected.get(key);
      if (prior?.page.text.includes(page.text)) continue;
      sectionChars += page.text.length + (prior ? 2 : 0);
      if (!prior) newPages.add(key);
    }
    // Parent sections are all-or-nothing: never omit the second half of a
    // multi-page procedure merely because the context budget is nearly full.
    if (chars + sectionChars > 48000 || selected.size + newPages.size > 12) continue;
    for (const page of hit.pages) {
      const key = `${hit.doc_id}:${page.page}`;
      const prior = selected.get(key);
      if (prior?.page.text.includes(page.text)) continue;
      const extra = page.text.length + (prior ? 2 : 0);
      const segment = { ordinal: hit.section_ordinal, text: page.text };
      if (prior) {
        prior.segments.push(segment);
        prior.segments.sort((a, b) => a.ordinal - b.ordinal);
        prior.page.text = prior.segments.map((s) => s.text).join("\n\n");
      } else selected.set(key, { hit, page: { ...page }, segments: [segment] });
      chars += extra;
    }
  }
  for (const { hit, page } of selected.values()) {
    (result.excerpts[hit.doc_id] ??= []).push({ page: page.page, text: page.text });
    if (hit.manual_key && hit.brand && hit.doc_kind) result.evidence.push({
      evidence_id: `${hit.index_id}:p${page.page}`,
      document_id: hit.doc_id, document_hash: hit.document_hash,
      index_version: `${CHUNK_VERSION}:${hit.index_id}`,
      manual_key: hit.manual_key, title: byId.get(hit.doc_id)!.title,
      brand: hit.brand, models: hit.models, doc_kind: hit.doc_kind, match_level: "covers_model",
      pdf_page: page.page, page_label: page.page_label,
      // The authenticated route replaces this with a signed PDF link when a
      // file is stored. Never fabricate a GET URL for the POST-only URL API.
      document_url: "/knowledge", text: page.text,
    });
  }
  return result;
}

export async function retrieveManuals(db: KnowledgeDb, input: SearchInput): Promise<Retrieval> {
  const query = input.query.slice(0, 2000);
  if (hybridEnabled()) {
    let vector: number[] | null = null;
    if (voyageConfigured() && input.strategy !== "lexical") {
      try { [vector] = await embedTexts([query], "query"); }
      catch { console.warn("Manual retrieval: embedding unavailable; using lexical ranking"); }
    }
    try {
      const found = await db.rpc("search_doc_chunks", {
        question: query, query_embedding: vector ? JSON.stringify(vector) : null,
        model_name: EMBEDDING_MODEL, chunk_version: CHUNK_VERSION,
        equipment_model: input.equipment?.modelNumber ?? null,
        equipment_brand: input.equipment?.brand ?? null,
        equipment_category: input.category, query_codes: extractCodes(query), max_results: 15,
      });
      if (found.error) throw new Error("hybrid_search_failed");
      const hits = (found.data ?? []) as Hit[];
      if (hits.length) {
        let chosen = hits.slice(0, 5);
        let mode: Retrieval["mode"] = vector ? "fused" : "lexical";
        if (voyageConfigured() && input.strategy !== "lexical") {
          try {
            const order = await rerankTexts(query, hits.map((h) => h.content));
            chosen = order.map((i) => hits[i]);
            if (vector) mode = "hybrid";
          } catch { console.warn("Manual retrieval: reranker unavailable; keeping fused order"); }
        }
        return expand(chosen, input, mode);
      }
      // A known model may never fall back to unverified/similar manuals.
      if (input.equipment) return { excerpts: {}, evidence: [], mode: vector ? "fused" : "lexical" };
    } catch { console.warn("Manual retrieval: chunk search unavailable"); }
  }
  if (input.equipment) return { excerpts: {}, evidence: [], mode: "unavailable" };
  // Migration/rollout or provider failures must not remove existing FTS.
  const legacy = await db.rpc("search_doc_pages", {
    question: query, equipment_category: input.category, max_results: 6,
  });
  const result: Retrieval = { excerpts: {}, evidence: [], mode: legacy.error ? "unavailable" : "legacy" };
  if (legacy.error) {
    console.warn("Manual retrieval: legacy page search unavailable");
    return result;
  }
  let legacyChars = 0;
  for (const p of (legacy.data ?? []) as { doc_id: string; page: number; content: string }[]) {
    if (!input.docs.some((d) => d.id === p.doc_id)) continue;
    // Keep whole bounded pages rather than an arbitrary mid-procedure prefix.
    if (p.content.length <= 20000 && legacyChars + p.content.length <= 48000) {
      (result.excerpts[p.doc_id] ??= []).push({ page: p.page, text: p.content });
      legacyChars += p.content.length;
    }
  }
  return result;
}
