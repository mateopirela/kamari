/**
 * Compare FTS+codes against hybrid+reranking on the SAME indexed corpus.
 * Dry-run by default; --execute authorizes provider charges on an explicitly
 * configured backend. The existing 14-case loader keeps labels out of queries.
 */
import { spawnSync } from "node:child_process";
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { hybridEnabled } from "../src/lib/manual-index.ts";
import { retrieveManuals } from "../src/lib/manual-retrieval.ts";
import { voyageConfigured } from "../src/lib/voyage.ts";

const loaded = spawnSync("uv", ["run", "--project", "agents/technician", "python", "-c", `
import json
from pathlib import Path
from technician.evaluation import load_cases
cases = load_cases(Path("agents/technician/eval/golden.json"), Path("eval-data"))
print(json.dumps([{"request": r.model_dump(), "manual_key": k, "expected_pages": sorted(p)}
                  for r, k, p in cases]))
`], { encoding: "utf8" });
if (loaded.status !== 0) throw new Error("Golden case loader failed; check uv/technician dependencies");
const cases = JSON.parse(loaded.stdout);
const execute = process.argv.includes("--execute");
if (process.argv.slice(2).some((arg) => arg !== "--execute")) throw new Error("Only --execute is supported");
if (!execute) {
  console.log(JSON.stringify({
    dry_run: true, cases: cases.length, strategies: ["lexical", "hybrid"],
    note: "No backend/provider requests made. --execute evaluates indexed manuals and incurs API charges.",
  }));
} else {
  if (!hybridEnabled() || !voyageConfigured() || !process.env.AMPLIFY_BACKEND_URL)
    throw new Error("Set backend, HYBRID_RETRIEVAL_ENABLED=1 and VOYAGE_API_KEY for an approved evaluation environment");
  const db = createClient(process.env.AMPLIFY_BACKEND_URL, {
    awsCredentialsProvider: fromNodeProviderChain(), db: { timeout: 15000, retry: false },
  });
  const docs = [];
  for (let offset = 0; ; offset += 100) {
    const res = await db.from("docs").select("id, title").order("id").range(offset, offset + 99);
    if (res.error) throw new Error("Evaluation corpus unavailable");
    docs.push(...res.data);
    if (res.data.length < 100) break;
  }
  const results = { lexical: [], hybrid: [] };
  for (const strategy of ["lexical", "hybrid"]) {
    for (const item of cases) {
      const r = item.request;
      const retrieval = await retrieveManuals(db, {
        query: [
          r.question, `${r.equipment.brand} ${r.equipment.model_number}`,
          r.reported_issue, ...r.observations.slice(-2),
        ].join("\n").slice(0, 2000),
        category: "", // No category boost: held identical across both arms.
        equipment: { modelNumber: r.equipment.model_number, brand: r.equipment.brand },
        docs, strategy,
      });
      // Do not label provider-outage results "hybrid".
      if (strategy === "hybrid" && retrieval.mode !== "hybrid")
        throw new Error(`Hybrid evaluation degraded for ${r.request_id}; results are not comparable`);
      const relevant = retrieval.evidence.map((e) =>
        e.manual_key === item.manual_key && item.expected_pages.includes(e.page_label));
      const matched = new Set(retrieval.evidence.filter((_, i) => relevant[i]).map((e) => e.page_label));
      const first = relevant.indexOf(true);
      results[strategy].push({
        id: r.request_id, context_page_recall: matched.size / item.expected_pages.length,
        reciprocal_page_rank: first < 0 ? 0 : 1 / (first + 1),
        hit: first >= 0, evidence_pages: retrieval.evidence.length,
      });
    }
  }
  for (const [strategy, rows] of Object.entries(results)) {
    const mean = (field) => rows.reduce((total, r) => total + Number(r[field]), 0) / rows.length;
    console.log(JSON.stringify({
      strategy, cases: rows.length, context_page_recall: mean("context_page_recall"),
      context_page_mrr: mean("reciprocal_page_rank"), hit_rate: mean("hit"), results: rows,
      scoring: "Exact (manual_key, printed-page) pairs after <=5-child parent expansion (<=12 pages). Not a generation/semantic-correctness evaluation.",
    }));
  }
}
