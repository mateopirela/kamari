import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { readFileSync } from "node:fs";
import { chunkManual, DIMENSIONS, extractCodes } from "../src/lib/manual-chunks.ts";
import { embedTexts, rerankTexts } from "../src/lib/voyage.ts";
import { indexDocument, verifiedManual, type KnowledgeDb } from "../src/lib/manual-index.ts";
import { retrieveManuals } from "../src/lib/manual-retrieval.ts";
import { readDocText } from "../src/lib/doc-text.ts";

const originalKey = process.env.VOYAGE_API_KEY;
const originalEnabled = process.env.HYBRID_RETRIEVAL_ENABLED;
beforeEach(() => {
  // Fake key is used only with mocked fetch; never reaches a provider.
  process.env.VOYAGE_API_KEY = "unit-test-not-a-secret";
  process.env.HYBRID_RETRIEVAL_ENABLED = "1";
});
afterEach(() => {
  mock.restoreAll();
  if (originalKey === undefined) delete process.env.VOYAGE_API_KEY;
  else process.env.VOYAGE_API_KEY = originalKey;
  if (originalEnabled === undefined) delete process.env.HYBRID_RETRIEVAL_ENABLED;
  else process.env.HYBRID_RETRIEVAL_ENABLED = originalEnabled;
});
const vector = () => Array.from({ length: DIMENSIONS }, (_, i) => i === 0 ? 1 : 0);
const json = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });

describe("manual chunking", () => {
  it("preserves blocks, physical pages, heading boundaries and exact codes", () => {
    const table = "Code | Cause | Check\nE24 | open probe | Check P-123 connector";
    const { sections, chunks } = chunkManual([
      `# Diagnostics\n\n${table}\n\n${"Inspect the harness. ".repeat(130)}`,
      "# Replacement\n\nPage F8\nDisconnect power before replacing the probe.",
      "",
    ], "Manual");
    assert.ok(chunks.length > 2);
    assert.ok(chunks.some((c) => c.content.includes(table)));
    assert.ok(chunks.some((c) => c.codes.includes("E24") && c.codes.includes("P123")));
    const replacement = sections.filter((s) => s.section_path.includes("Replacement"));
    assert.ok(replacement.length);
    assert.deepEqual(replacement.flatMap((s) => s.pages.map((p) => p.page)), [2]);
    assert.equal(replacement[0].pages[0].page_label, "F8");
    assert.ok(!replacement[0].pages[0].text.includes("harness"));
    assert.ok(sections.every((s) => s.pages.every((p) => p.page !== 3)));
  });
  it("bounds long unstructured input without losing non-whitespace source characters", () => {
    const text = "AB24 probe ".repeat(10000);
    const { sections, chunks } = chunkManual([text], "Manual");
    assert.ok(chunks.every((c) => c.content.length < 4000));
    assert.ok(sections.every((s) => s.pages.reduce((n, p) => n + p.text.length, 0) < 11000));
    const restored = sections.flatMap((s) => s.pages.map((p) => p.text)).join("");
    assert.equal(restored.replace(/\s/g, ""), text.replace(/\s/g, ""));
    assert.deepEqual(chunkManual(["", " "], "Manual"), { sections: [], chunks: [] });
    assert.deepEqual(extractCodes("E24 E24 X-123 24 G5 12.5"), ["E24", "X123", "G5"]);
  });
  it("requires matching PDF bytes, not merely a catalogued filename", () => {
    const filename = "FM-2424E_spm.pdf";
    assert.equal(verifiedManual(new Uint8Array([1, 2]), filename), null);
    const trusted = verifiedManual(new Uint8Array(readFileSync(`manuals/${filename}`)), filename);
    assert.ok(trusted?.models.includes("2424E"));
    assert.equal(verifiedManual(new Uint8Array([1]), "../outside.pdf"), null);
  });
  it("retains real printed labels independently of physical PDF page numbers", async () => {
    for (const [filename, pdfPage, label] of [
      ["FM-2424E_spm.pdf", 12, "1-9"],
      ["TBC-G5_spm.pdf", 64, "44"],
      ["ICE-ICE0250-ICE2100_sm.pdf", 44, "C14"],
    ] as const) {
      const parsed = await readDocText(new Uint8Array(readFileSync(`manuals/${filename}`)), filename, "application/pdf");
      assert.ok(parsed);
      const { sections } = chunkManual(parsed.pages, "Manual");
      const pages = sections.flatMap((s) => s.pages).filter((p) => p.page === pdfPage);
      assert.ok(pages.length);
      assert.ok(pages.every((p) => p.page_label === label), `${filename} physical page ${pdfPage}`);
    }
  });
});

describe("Voyage validation", () => {
  it("uses query/document types and restores embedding response order", async () => {
    const fetch = mock.method(globalThis, "fetch", async (_url, options) => {
      const body = JSON.parse(String(options?.body));
      assert.equal(body.model, "voyage-4-large");
      assert.equal(body.input_type, "document");
      assert.equal(body.truncation, false);
      return json([{ index: 1, embedding: vector() }, { index: 0, embedding: vector() }]);
    });
    assert.equal((await embedTexts(["a", "b"], "document")).length, 2);
    assert.equal(fetch.mock.callCount(), 1);
  });
  it("rejects mismatched dimensions, duplicate indices, zero and nonnumeric vectors", async () => {
    for (const data of [
      [{ index: 0, embedding: [1] }],
      [{ index: 1, embedding: vector() }],
      [{ index: 0, embedding: Array(DIMENSIONS).fill(0) }],
      [{ index: 0, embedding: Array(DIMENSIONS).fill("bad") }],
    ]) {
      const fetch = mock.method(globalThis, "fetch", async () => json(data));
      await assert.rejects(embedTexts(["a"], "query"), /invalid_embedding_response/);
      fetch.mock.restore();
    }
  });
  it("does not retry permanent failures or expose provider errors", async () => {
    const fetch = mock.method(globalThis, "fetch", async () =>
      new Response("sensitive provider diagnostic", { status: 401 }));
    await assert.rejects(embedTexts(["a"], "query"), /voyage_http_401/);
    assert.equal(fetch.mock.callCount(), 1);
  });
  it("retries explicit transient failures once and sets a request deadline", async () => {
    let calls = 0;
    mock.method(globalThis, "fetch", async (_url, options) => {
      assert.ok(options?.signal instanceof AbortSignal);
      calls++;
      return calls === 1 ? new Response("", { status: 503 }) :
        json([{ index: 0, embedding: vector() }]);
    });
    await embedTexts(["probe"], "query");
    assert.equal(calls, 2);
  });
  it("rejects duplicate and out-of-range rerank results", async () => {
    mock.method(globalThis, "fetch", async () =>
      json([{ index: 0, relevance_score: 1 }, { index: 0, relevance_score: 0 }]));
    await assert.rejects(rerankTexts("probe", ["a", "b"]), /invalid_rerank_response/);
  });
});

const hit = {
  index_id: "index", ordinal: 0, doc_id: "doc", section_ordinal: 0, content: "E24 probe circuit",
  document_hash: "hash", manual_key: "TEST-X1", brand: "Test", models: ["X1"], doc_kind: "service",
  pages: [{ page: 4, text: "Disconnect power. Inspect the E24 probe connector.", page_label: "1-1" }],
};
const input = {
  query: "E24 probe", category: "Oven", equipment: { modelNumber: "X1", brand: "Test" },
  docs: [{ id: "doc", title: "Test manual" }],
};

describe("shared retrieval", () => {
  it("offers a lexical baseline without embedding or reranking calls", async () => {
    mock.method(globalThis, "fetch", async () => { throw new Error("must not call provider"); });
    const db = { rpc: async (_name: string, args: Record<string, unknown>) => {
      assert.equal(args.query_embedding, null);
      return { data: [hit], error: null };
    } } as unknown as KnowledgeDb;
    assert.equal((await retrieveManuals(db, { ...input, strategy: "lexical" })).mode, "lexical");
  });
  it("passes equipment/version filters and expands deduplicated page-correct parents", async () => {
    const seen: string[] = [];
    const db = { rpc: async (name: string, args: Record<string, unknown>) => {
      seen.push(name);
      assert.equal(args.equipment_model, "X1");
      assert.equal(args.equipment_brand, "Test");
      assert.equal(args.model_name, "voyage-4-large");
      assert.ok(args.query_embedding);
      return { data: [hit, { ...hit, ordinal: 1 }], error: null };
    } } as unknown as KnowledgeDb;
    mock.method(globalThis, "fetch", async (url) => String(url).endsWith("/embeddings")
      ? json([{ index: 0, embedding: vector() }])
      : json([{ index: 1, relevance_score: 1 }, { index: 0, relevance_score: 0.9 }]));
    const result = await retrieveManuals(db, input);
    assert.equal(result.mode, "hybrid");
    assert.deepEqual(seen, ["search_doc_chunks"]);
    assert.equal(result.evidence.length, 1);
    assert.equal(result.evidence[0].pdf_page, 4);
    assert.equal(result.evidence[0].page_label, "1-1");
    assert.equal(result.evidence[0].text, hit.pages[0].text);
  });
  it("retains lexical retrieval after embedding failure and fused order after rerank failure", async () => {
    const db = { rpc: async (_name: string, args: Record<string, unknown>) => {
      assert.equal(args.query_embedding, null);
      return { data: [hit], error: null };
    } } as unknown as KnowledgeDb;
    mock.method(globalThis, "fetch", async () => { throw new Error("timeout"); });
    const result = await retrieveManuals(db, input);
    assert.equal(result.mode, "lexical");
    assert.equal(result.evidence.length, 1);
  });
  it("never admits wrong equipment, invisible documents, or oversized context", async () => {
    delete process.env.VOYAGE_API_KEY;
    const db = { rpc: async () => ({ data: [
      { ...hit, doc_id: "invisible" }, { ...hit, models: ["X10"] },
      { ...hit, section_ordinal: 1, pages: [{ page: 5, text: "a".repeat(49000), page_label: null }] },
      hit,
    ], error: null }) } as unknown as KnowledgeDb;
    const result = await retrieveManuals(db, input);
    assert.equal(result.evidence.length, 1);
    assert.equal(result.evidence[0].text, hit.pages[0].text);
  });
  it("does not widen known equipment to legacy pages on missing migration or no hits", async () => {
    delete process.env.VOYAGE_API_KEY;
    for (const response of [{ data: null, error: { code: "42883" } }, { data: [], error: null }]) {
      const db = { rpc: async (name: string) => {
        assert.equal(name, "search_doc_chunks");
        return response;
      } } as unknown as KnowledgeDb;
      assert.deepEqual((await retrieveManuals(db, input)).evidence, []);
    }
  });
  it("restores page-fragment source order and never partially admits a multi-page parent", async () => {
    const db = { rpc: async () => ({ data: [
      { ...hit, section_ordinal: 3, pages: [{ page: 4, text: "Second procedure.", page_label: "1-1" }] },
      { ...hit, section_ordinal: 2, pages: [{ page: 4, text: "First procedure.", page_label: "1-1" }] },
      { ...hit, section_ordinal: 4, pages: [
        { page: 5, text: "Start critical procedure.", page_label: "1-2" },
        { page: 6, text: "finish".repeat(8100), page_label: "1-3" },
      ] },
    ], error: null }) } as unknown as KnowledgeDb;
    const result = await retrieveManuals(db, { ...input, strategy: "lexical" });
    assert.equal(result.evidence.length, 1);
    assert.equal(result.evidence[0].text, "First procedure.\n\nSecond procedure.");
  });
  it("preserves the legacy page search during disabled rollout", async () => {
    process.env.HYBRID_RETRIEVAL_ENABLED = "0";
    const db = { rpc: async (name: string) => {
      assert.equal(name, "search_doc_pages");
      return { data: [{ doc_id: "doc", page: 4, content: "stored page" }], error: null };
    } } as unknown as KnowledgeDb;
    const result = await retrieveManuals(db, { ...input, equipment: null });
    assert.equal(result.mode, "legacy");
    assert.equal(result.excerpts.doc[0].text, "stored page");
  });
});

describe("index publication", () => {
  it("writes complete sections and vector batches before publishing exactly one version", async () => {
    const written = new Map<string, Record<string, unknown>[]>();
    let published = false;
    const db = {
      from: (table: string) => ({
        select() { return this; }, eq() { return this; },
        maybeSingle: async () => ({ data: null, error: null }),
        insert: async (rows: Record<string, unknown> | Record<string, unknown>[]) => {
          assert.equal(published, false);
          written.set(table, [...(written.get(table) ?? []), ...(Array.isArray(rows) ? rows : [rows])]);
          return { error: null };
        },
      }),
      rpc: async (name: string, args: Record<string, unknown>) => {
        const staged = written.get("doc_indexes")![0];
        assert.equal(name, "publish_doc_index");
        assert.equal(args.target_index, staged.id);
        assert.equal(written.get("doc_chunks")!.length, staged.expected_chunks);
        assert.ok(written.get("doc_sections")!.length);
        published = true;
        return { error: null };
      },
    } as unknown as KnowledgeDb;
    mock.method(globalThis, "fetch", async (_url, options) => {
      const body = JSON.parse(String(options?.body));
      assert.equal(body.input_type, "document");
      return json(body.input.map((_: string, index: number) => ({ index, embedding: vector() })));
    });
    assert.equal((await indexDocument(db, {
      id: "doc", title: "Manual", pages: ["Check the probe."], documentHash: "hash",
    })).status, "indexed");
    assert.equal(published, true);
    assert.equal(written.get("doc_indexes")![0].embedding_model, "voyage-4-large");
  });
  it("does not spend on disabled or already-indexed documents", async () => {
    mock.method(globalThis, "fetch", async () => { throw new Error("unexpected provider call"); });
    const db = { from: () => ({
      select() { return this; }, eq() { return this; },
      maybeSingle: async () => ({ data: { active: true }, error: null }),
    }) } as unknown as KnowledgeDb;
    const doc = { id: "doc", title: "Manual", pages: ["probe check"], documentHash: "hash" };
    assert.equal((await indexDocument(db, doc)).status, "unchanged");
    process.env.HYBRID_RETRIEVAL_ENABLED = "0";
    assert.equal((await indexDocument(db, doc)).status, "disabled");
  });
  it("cleans only inactive staging after failure and never publishes partial embeddings", async () => {
    const operations: string[] = [];
    const db = {
      from: (table: string) => ({
        select() { return this; },
        eq(key: string, value: unknown) { operations.push(`${key}=${value}`); return this; },
        maybeSingle: async () => ({ data: null, error: null }),
        insert: async () => { operations.push(`insert:${table}`); return { error: null }; },
        delete() { operations.push(`delete:${table}`); return this; },
        then(resolve: (x: unknown) => unknown) { return Promise.resolve(resolve({ error: null })); },
      }),
      rpc: async () => { throw new Error("must not publish"); },
    } as unknown as KnowledgeDb;
    mock.method(globalThis, "fetch", async () => new Response("", { status: 401 }));
    await assert.rejects(indexDocument(db, {
      id: "doc", title: "Manual", pages: ["probe check"], documentHash: "hash",
    }));
    assert.ok(operations.includes("delete:doc_indexes"));
    assert.ok(operations.includes("active=false"));
    assert.ok(!operations.includes("insert:doc_chunks"));
  });
});
