/**
 * Server-only bridge from the chat agent path to the Python TechnicianAgent.
 * Resolves equipment from a freeform device string, runs the CLI with a Request
 * JSON on stdin, and formats the structured Response into spoken plain text.
 *
 * Only import from route handlers.
 *
 *   TECHNICIAN_ENABLED   "0" disables; otherwise on when uv/project is usable
 *   TECHNICIAN_MODEL     OpenAI model id (passed through to the CLI)
 *   TECHNICIAN_MANUALS   PDF directory (default: <repo>/manuals)
 *   TECHNICIAN_PROJECT   path to agents/technician (default: <repo>/agents/technician)
 *   TECHNICIAN_UV        uv binary (default: "uv")
 *   OPENAI_API_KEY       required by TechnicianAgent composition
 */
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { KnowledgeDoc } from "./data";
import type { AgentResult, TurnLog } from "./agent-server";
import type { ManualEvidence } from "./manual-retrieval.ts";

const REPO_ROOT = path.resolve(process.cwd());
const DEFAULT_PROJECT = path.join(REPO_ROOT, "agents", "technician");
const DEFAULT_MANUALS = path.join(REPO_ROOT, "manuals");
const DEFAULT_CATALOG = path.join(
  DEFAULT_PROJECT,
  "src",
  "technician",
  "catalog.json",
);

/** Stable hash for agent_turns.system_sha; groups turns by integration version. */
export const TECHNICIAN_SYSTEM_SHA = createHash("sha256")
  .update("technician-agent-web-v2-hybrid-evidence")
  .digest("hex");

export interface CatalogEntry {
  filename: string;
  manual_key: string;
  brand: string;
  models: string[];
  title: string;
  doc_kind: string;
}

export interface EquipmentMatch {
  modelNumber: string;
  brand: string;
  manualKey: string;
  title: string;
}

export interface TechnicianSource {
  document_id?: string;
  evidence_id: string;
  manual_key: string;
  title: string;
  brand: string;
  pdf_page: number;
  page_label: string | null;
}

export interface TechnicianStep {
  id: string;
  order: number;
  instruction: string;
  when: string;
  expected_observations: string[];
  stop_conditions: string[];
  evidence_ids: string[];
}

export interface TechnicianResponse {
  request_id: string;
  trace_id: string;
  status:
    | "answered"
    | "needs_clarification"
    | "knowledge_pending"
    | "insufficient_evidence"
    | "needs_review"
    | "temporarily_unavailable";
  summary: string;
  steps: TechnicianStep[];
  warnings: string[];
  sources: TechnicianSource[];
  questions: string[];
  error_code: string | null;
  usage?: {
    model?: string;
    calls?: number;
    input_tokens?: number;
    output_tokens?: number;
    duration_seconds?: number;
  };
}

export interface TechnicianAskInput {
  repairId: string;
  device: string;
  issue: string;
  question: string;
  /** Prior technician-reported observations only (user chat / notes). */
  observations: string[];
  equipment: EquipmentMatch;
  /** Only caller-scoped server retrieval may provide this; never HTTP input. */
  knowledge?: { status: "ready" | "missing" | "failed"; evidence: ManualEvidence[] };
}

/** Same identity rules as agents/technician knowledge.identity(). */
export function identity(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function loadCatalog(catalogPath = process.env.TECHNICIAN_CATALOG || DEFAULT_CATALOG): CatalogEntry[] {
  try {
    const raw = JSON.parse(readFileSync(catalogPath, "utf8")) as CatalogEntry[];
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

/**
 * Match a freeform repair.device string to exactly one catalogued model.
 * Longer model tokens win so "ICE0500HA5" beats a shorter accidental substring.
 */
export function resolveEquipment(
  device: string,
  catalog: CatalogEntry[] = loadCatalog(),
): EquipmentMatch | null {
  const hay = identity(device);
  if (!hay) return null;

  type Hit = { entry: CatalogEntry; model: string; len: number };
  const hits: Hit[] = [];
  for (const entry of catalog) {
    for (const model of entry.models) {
      const id = identity(model);
      // Permit formatting separators INSIDE a model, not a prefix match such
      // as G5 in G500 or CF1B-FS in an unverified CF1B-FS-X variant.
      const pattern = id.split("").join("[\\s._/-]*");
      const exact = id && new RegExp(
        `(?:^|[^A-Za-z0-9_/-])${pattern}(?=$|[^A-Za-z0-9_/-])`, "i",
      ).test(device);
      if (exact) hits.push({ entry, model, len: id.length });
    }
  }
  if (!hits.length) return null;
  hits.sort((a, b) => b.len - a.len);
  const bestLen = hits[0].len;
  const top = hits.filter((h) => h.len === bestLen);
  const models = new Set(top.map((h) => identity(h.model)));
  if (models.size !== 1) return null;
  const hit = top[0];
  // Prefer a brand that also appears in the device string when several docs share a model.
  const namedBrands = top.filter((h) => hay.includes(identity(h.entry.brand)));
  const brands = new Set((namedBrands.length ? namedBrands : top).map((h) => identity(h.entry.brand)));
  if (brands.size !== 1) return null;
  const brandHit = namedBrands[0] ?? hit;
  return {
    modelNumber: brandHit.model,
    brand: brandHit.entry.brand,
    manualKey: brandHit.entry.manual_key,
    title: brandHit.entry.title,
  };
}

/** Whether the web path should attempt TechnicianAgent for this turn. */
export function shouldUseTechnician(opts: {
  equipment: EquipmentMatch | null;
  question: string;
  imageCount: number;
}): boolean {
  if (process.env.TECHNICIAN_ENABLED === "0") return false;
  if (!opts.equipment) return false;
  // Photo-only turns need vision; Bedrock keeps those.
  if (opts.imageCount > 0 && !opts.question.trim()) return false;
  if (!opts.question.trim()) return false;
  return true;
}

function pageCite(source: TechnicianSource): string {
  const page = source.page_label?.trim() || String(source.pdf_page);
  return `${source.title}, page ${page}`;
}

/** Speech-friendly plain text for the existing chat UI. */
export function formatTechnicianReply(response: TechnicianResponse): string {
  const parts: string[] = [];
  if (response.summary.trim()) parts.push(response.summary.trim());

  const byId = new Map(response.sources.map((s) => [s.evidence_id, s]));
  const ordered = [...response.steps].sort((a, b) => a.order - b.order);
  for (const step of ordered) {
    let line = `${step.order}. ${step.instruction.trim()}`;
    if (step.when?.trim()) line += ` When: ${step.when.trim()}.`;
    if (step.expected_observations?.length)
      line += ` Expect: ${step.expected_observations.join("; ")}.`;
    if (step.stop_conditions?.length)
      line += ` Stop if: ${step.stop_conditions.join("; ")}.`;
    const cites = step.evidence_ids
      .map((id) => byId.get(id))
      .filter((s): s is TechnicianSource => Boolean(s))
      .map(pageCite);
    if (cites.length) line += ` (${[...new Set(cites)].join("; ")})`;
    parts.push(line);
  }

  for (const w of response.warnings ?? []) {
    if (w.trim()) parts.push(`Warning: ${w.trim()}`);
  }

  if (
    (response.status === "needs_clarification" || response.status === "needs_review") &&
    response.questions?.length
  ) {
    parts.push(
      response.questions.length === 1
        ? `I need to know: ${response.questions[0]}`
        : `I need to know:\n${response.questions.map((q, i) => `${i + 1}) ${q}`).join("\n")}`,
    );
  } else if (response.questions?.length && response.status !== "answered") {
    for (const q of response.questions) parts.push(q);
  }

  return parts.filter(Boolean).join("\n\n").trim();
}

function titleTokens(value: string): Set<string> {
  return new Set((value.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter((t) => t.length >= 3));
}

function tokenOverlap(a: string, b: string): number {
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  let n = 0;
  for (const t of ta) if (tb.has(t)) n += 1;
  return n;
}

/** Map Technician manual titles onto app knowledge-base document ids. */
export function mapSourcesToDocs(
  sources: TechnicianSource[],
  docs: KnowledgeDoc[],
): string[] {
  const ids: string[] = [];
  for (const source of sources) {
    if (source.document_id) {
      if (docs.some((d) => d.id === source.document_id) && !ids.includes(source.document_id))
        ids.push(source.document_id);
      continue;
    }
    const titleId = identity(source.title);
    const keyId = identity(source.manual_key);
    const brandId = identity(source.brand);
    let best: { id: string; score: number } | null = null;
    for (const d of docs) {
      const dt = identity(d.title);
      let score = tokenOverlap(`${source.brand} ${source.title} ${source.manual_key}`, d.title);
      if (dt === titleId) score += 10;
      else if (dt.includes(titleId) || titleId.includes(dt)) score += 6;
      if (keyId.length > 3 && dt.includes(keyId)) score += 5;
      // manual_key fragments like EC402s / G5 often appear in KB titles.
      for (const part of source.manual_key.split(/[-_\s]+/)) {
        const p = identity(part);
        if (p.length >= 3 && dt.includes(p)) score += 3;
      }
      if (brandId && dt.includes(brandId)) score += 1;
      if (score >= 4 && (!best || score > best.score)) best = { id: d.id, score };
    }
    if (best && !ids.includes(best.id)) ids.push(best.id);
  }
  return ids;
}

export function technicianConfigured(): boolean {
  if (process.env.TECHNICIAN_ENABLED === "0") return false;
  // Soft gate: key is required for live answers; without it we skip to Bedrock.
  if (!process.env.OPENAI_API_KEY && process.env.TECHNICIAN_ENABLED !== "1") return false;
  return true;
}

function projectPaths() {
  const project = process.env.TECHNICIAN_PROJECT || DEFAULT_PROJECT;
  const manuals = process.env.TECHNICIAN_MANUALS || DEFAULT_MANUALS;
  const catalog = process.env.TECHNICIAN_CATALOG || path.join(project, "src", "technician", "catalog.json");
  const cache = process.env.TECHNICIAN_CACHE || path.join(project, ".cache");
  const uv = process.env.TECHNICIAN_UV || "uv";
  const deadline = Number(process.env.TECHNICIAN_DEADLINE_SECONDS || "60");
  const callTimeout = Number(process.env.TECHNICIAN_CALL_TIMEOUT || "20");
  return { project, manuals, catalog, cache, uv, deadline, callTimeout };
}

function runUv(
  args: string[],
  stdin: string,
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const { uv } = projectPaths();
  return new Promise((resolve) => {
    const child = spawn(uv, args, {
      env: process.env,
      cwd: REPO_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr || err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.write(stdin);
    child.stdin.end();
  });
}

function parseResponseJson(stdout: string): TechnicianResponse | null {
  const text = stdout.trim();
  if (!text) return null;
  // CLI prints a single JSON object; tolerate leading/trailing noise by finding braces.
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as TechnicianResponse;
  } catch {
    return null;
  }
}

/**
 * Ask TechnicianAgent for one turn. Returns an AgentResult compatible with
 * /api/agent logging. ok:false with code temporarily_unavailable means the
 * caller may fall through to Bedrock; other ok:true statuses (including
 * abstentions) are final answers for this turn.
 */
export async function askTechnician(input: TechnicianAskInput): Promise<
  AgentResult & {
    response?: TechnicianResponse;
    sourceDocIds: string[];
    technicianSources: TechnicianSource[];
  }
> {
  const started = Date.now();
  const { project, manuals, catalog, cache, deadline, callTimeout } = projectPaths();
  const requestId = randomUUID();
  const payload = {
    request_id: requestId,
    repair_id: input.repairId,
    equipment: {
      model_number: input.equipment.modelNumber,
      brand: input.equipment.brand,
    },
    question: input.question.slice(0, 4000),
    reported_issue: input.issue.slice(0, 4000),
    observations: input.observations
      .map((o) => o.trim())
      .filter(Boolean)
      .slice(-8)
      .map((o) => o.slice(0, 1500)),
    ...(input.knowledge ? { knowledge: input.knowledge } : {}),
  };

  const args = [
    "run",
    "--project",
    project,
    "python",
    "-m",
    "technician",
    "--manuals",
    manuals,
    "--cache",
    cache,
    "--catalog",
    catalog,
    "--deadline",
    String(Number.isFinite(deadline) && deadline > 0 ? deadline : 60),
    "--call-timeout",
    String(Number.isFinite(callTimeout) && callTimeout > 0 ? callTimeout : 20),
    ...(process.env.TECHNICIAN_MODEL ? ["--model", process.env.TECHNICIAN_MODEL] : []),
    "ask",
    "--json-stdin",
    "--no-memory",
    ...(input.knowledge ? ["--supplied-evidence"] : []),
  ];

  const timeoutMs =
    (Number.isFinite(deadline) && deadline > 0 ? deadline : 60) * 1000 + 15_000;
  const { code, stdout, stderr } = await runUv(args, JSON.stringify(payload), timeoutMs);
  const latencyMs = Date.now() - started;
  const response = parseResponseJson(stdout);

  const baseLog = (extra: Partial<TurnLog> = {}): TurnLog => ({
    model: `technician:${response?.usage?.model || process.env.TECHNICIAN_MODEL || "gpt-4.1"}`,
    systemSha: TECHNICIAN_SYSTEM_SHA,
    messages: [
      {
        role: "user",
        content: {
          equipment: payload.equipment,
          question: payload.question,
          reported_issue: payload.reported_issue,
          observations: payload.observations,
        },
      },
      ...(response
        ? [
            {
              role: "assistant",
              content: {
                status: response.status,
                summary: response.summary,
                steps: response.steps,
                questions: response.questions,
                warnings: response.warnings,
                sources: response.sources.map((s) => ({
                  evidence_id: s.evidence_id,
                  manual_key: s.manual_key,
                  title: s.title,
                  pdf_page: s.pdf_page,
                  page_label: s.page_label,
                })),
              },
            },
          ]
        : []),
    ],
    stopReason: response?.status ?? (code === null ? "spawn_error" : `exit_${code}`),
    inputTokens: response?.usage?.input_tokens ?? null,
    outputTokens: response?.usage?.output_tokens ?? null,
    cacheReadTokens: null,
    latencyMs,
    ...extra,
  });

  if (!response) {
    if (stderr) console.error("TechnicianAgent stderr", stderr.slice(0, 500));
    return {
      ok: false,
      status: 502,
      code: "unreachable",
      message: "The technician agent couldn't be reached.",
      log: baseLog(),
      sourceDocIds: [],
      technicianSources: [],
    };
  }

  if (response.status === "temporarily_unavailable") {
    return {
      ok: false,
      status: 503,
      code: response.error_code || "dependency_unavailable",
      message: response.summary || "The technician agent is temporarily unavailable.",
      log: baseLog(),
      response,
      sourceDocIds: [],
      technicianSources: response.sources ?? [],
    };
  }

  const text = formatTechnicianReply(response);
  if (!text) {
    return {
      ok: false,
      status: 502,
      code: "empty",
      message: "The technician agent returned no answer.",
      log: baseLog(),
      response,
      sourceDocIds: [],
      technicianSources: response.sources ?? [],
    };
  }

  return {
    ok: true,
    text,
    log: baseLog(),
    response,
    sourceDocIds: [],
    technicianSources: response.sources ?? [],
  };
}
