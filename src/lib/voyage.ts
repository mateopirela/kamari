/** Server-only Voyage transport; no provider payloads/errors enter logs. */
import { DIMENSIONS, EMBEDDING_MODEL } from "./manual-chunks.ts";

const API = "https://api.voyageai.com/v1";
export const voyageConfigured = () => Boolean(process.env.VOYAGE_API_KEY);

async function post(endpoint: string, body: unknown): Promise<unknown> {
  const key = process.env.VOYAGE_API_KEY;
  if (!key) throw new Error("voyage_not_configured");
  // At most one retry, and only for explicit transient HTTP failures.
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(`${API}/${endpoint}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    });
    if (res.ok) return res.json();
    if (!attempt && (res.status === 429 || res.status >= 500)) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      continue;
    }
    throw new Error(`voyage_http_${res.status}`);
  }
  throw new Error("voyage_failed");
}

export async function embedTexts(texts: string[], inputType: "query" | "document"): Promise<number[][]> {
  if (!texts.length) return [];
  if (texts.length > 32 || texts.some((s) => !s.trim() || s.length > 16000))
    throw new Error("invalid_embedding_input");
  const body = await post("embeddings", {
    input: texts, model: EMBEDDING_MODEL, input_type: inputType,
    output_dimension: DIMENSIONS, truncation: false,
  }) as { data?: { index: number; embedding: number[] }[] };
  if (!Array.isArray(body.data) || body.data.length !== texts.length)
    throw new Error("invalid_embedding_response");
  const ordered = [...body.data].sort((a, b) => a.index - b.index);
  if (ordered.some((d, i) => d.index !== i || !Array.isArray(d.embedding) ||
    d.embedding.length !== DIMENSIONS || d.embedding.some((n) => !Number.isFinite(n)) ||
    !d.embedding.some((n) => n !== 0)))
    throw new Error("invalid_embedding_response");
  return ordered.map((d) => d.embedding);
}

export async function rerankTexts(query: string, documents: string[]): Promise<number[]> {
  if (!documents.length) return [];
  const body = await post("rerank", {
    model: "rerank-2.5", query, documents, top_k: Math.min(5, documents.length),
    truncation: false,
  }) as { data?: { index: number; relevance_score: number }[] };
  if (!Array.isArray(body.data) || body.data.length !== Math.min(5, documents.length) ||
    new Set(body.data.map((d) => d.index)).size !== body.data.length ||
    body.data.some((d) => !Number.isInteger(d.index) || d.index < 0 ||
      d.index >= documents.length || !Number.isFinite(d.relevance_score)))
    throw new Error("invalid_rerank_response");
  return body.data.map((d) => d.index);
}
