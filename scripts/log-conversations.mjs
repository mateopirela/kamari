#!/usr/bin/env node
/**
 * Turns finished repair conversations into diagnostic-conversation files, the
 * same JSON format as the evals in eval-data/ (see eval-data/GUIDE.md), and
 * writes one per repair to conversation-logs/.
 *
 *   node scripts/log-conversations.mjs                 # every repair marked done
 *   node scripts/log-conversations.mjs --repair <id>   # one repair, done or not
 *   node scripts/log-conversations.mjs --force         # rewrite files that exist
 *   node scripts/log-conversations.mjs --dry-run       # show what would be sent
 *   node scripts/log-conversations.mjs --input repair.json   # no database: read
 *        { repair, chat, notes, turns } from a file (rows as the tables hold them)
 *
 * The conversation itself is copied word for word from chat_messages. Claude
 * (on Amazon Bedrock, like the app's agent) fills in what has to be judged:
 * the scenario, which manual pages each agent reply drew on, the notes a
 * technician would log, and the manual facts that came up. It is given only the
 * manual pages the agent was actually shown (read from the PDFs in manuals/
 * for TechnicianAgent turns, which log only citations), so every fact traces
 * to a page.
 *
 * Needs, like scripts/import-manuals.mjs (your AWS login bypasses row level
 * security):
 *   AMPLIFY_BACKEND_URL  the environment's backend (not needed with --input)
 *   AWS_REGION           the backend's region, for example us-east-1
 *   BEDROCK_REGION, AI_MODEL_ID  optional, as for the app's agent
 *
 * After a run, check the files:
 *   npx --yes ajv-cli@5.0.0 validate --spec=draft2020 \
 *     -s eval-data/schema/diagnostic-conversation.schema.json -d "conversation-logs/*.json"
 *   node eval-data/check-conversations.mjs conversation-logs
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const OUT_DIR = "conversation-logs";
const MODEL = process.env.BEDROCK_MODEL_ID ?? process.env.AI_MODEL_ID ?? "us.anthropic.claude-opus-5-5";
/** Characters of manual text sent per conversation; a dense page is about 5,000. */
const MAX_MANUAL_CHARS = 200_000;
/** Placeholder replies written while no model was connected (as in /api/agent). */
const STAND_IN = /knowledge-base lookup only|here is what the knowledge base has/;

const MANUALS = JSON.parse(readFileSync("manuals/index.json", "utf8"));
/** The TechnicianAgent's manual catalog, which titles the same files differently. */
const CATALOG_PATH = "agents/technician/src/technician/catalog.json";
const CATALOG = existsSync(CATALOG_PATH) ? JSON.parse(readFileSync(CATALOG_PATH, "utf8")) : [];

/** The file in manuals/ a document title refers to, under either agent's naming. */
export function fileForTitle(title) {
  const listed = Object.entries(MANUALS).find(([, m]) => m.title === title)?.[0];
  return listed ?? CATALOG.find((c) => c.title === title && MANUALS[c.filename])?.filename ?? null;
}

export const slug = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** The manual in manuals/ for this repair: by machine name, else by a retrieved document's title. */
export function findManual(device, retrievedTitles = []) {
  const byMachine = Object.keys(MANUALS).find((f) => MANUALS[f].machine === device);
  const file = byMachine ?? retrievedTitles.map(fileForTitle).find(Boolean);
  return file ? { file, ...MANUALS[file] } : null;
}

/**
 * The transcript as alternating technician/agent turns: stand-in replies
 * dropped, back-to-back messages from one side joined, and it starts with the
 * technician and ends with the agent.
 */
export function cleanTurns(chat) {
  const turns = [];
  for (const m of chat) {
    const text = (m.text ?? "").trim();
    if (!text || (m.role === "agent" && STAND_IN.test(text))) continue;
    const last = turns.at(-1);
    if (last?.role === m.role) {
      last.text += `\n\n${text}`;
      if (m.turn_id) last.turnIds.push(m.turn_id);
    } else turns.push({ role: m.role, text, turnIds: m.turn_id ? [m.turn_id] : [] });
  }
  while (turns[0]?.role === "agent") turns.shift();
  while (turns.at(-1)?.role === "user") turns.pop();
  return turns;
}

/**
 * The manual pages the agent was shown across the conversation, read back out
 * of the briefings logged in agent_turns: { title, page, text }, one per page.
 */
export function pagesShown(agentTurns) {
  const seen = new Map();
  for (const t of agentTurns) {
    const first = t.messages?.[0];
    const briefing = typeof first?.content === "string" ? first.content : "";
    for (const d of briefing.matchAll(/<document title=("(?:[^"\\]|\\.)*")[^>]*>([\s\S]*?)<\/document>/g)) {
      const title = JSON.parse(d[1]);
      for (const p of d[2].matchAll(/<page number="(\d+)">\n([\s\S]*?)\n<\/page>/g)) {
        const key = `${title}#${p[1]}`;
        if (!seen.has(key)) seen.set(key, { title, page: Number(p[1]), text: p[2] });
      }
    }
  }
  return [...seen.values()].sort((a, b) => a.title.localeCompare(b.title) || a.page - b.page);
}

/**
 * Pages the agent cited but whose text isn't in the log: the TechnicianAgent
 * logs only its citations. { title, page, label }, label being the printed
 * page number when known.
 */
export function pagesCited(agentTurns, shown = []) {
  const have = new Set(shown.map((p) => `${p.title}#${p.page}`));
  const cited = new Map();
  const add = (title, page, label = null) => {
    const key = `${title}#${page}`;
    if (!title || !Number.isInteger(page) || have.has(key)) return;
    if (!cited.has(key) || (label && !cited.get(key).label)) cited.set(key, { title, page, label });
  };
  for (const t of agentTurns) {
    const reply = t.messages?.[1]?.content;
    for (const s of (reply && typeof reply === "object" && reply.sources) || []) add(s.title, s.pdf_page, s.page_label);
    for (const s of t.sources ?? []) for (const page of s.pages ?? []) add(s.title, page);
  }
  return [...cited.values()];
}

/** Fills in cited pages' text from the PDFs in manuals/; pages that can't be read are dropped. */
async function readCited(cited) {
  const { readDocText } = await import("../src/lib/doc-text.ts");
  const files = new Map();
  const out = [];
  for (const c of cited) {
    const file = fileForTitle(c.title);
    if (!file || !existsSync(join("manuals", file))) continue;
    if (!files.has(file))
      files.set(file, (await readDocText(new Uint8Array(readFileSync(join("manuals", file))), file, "application/pdf"))?.pages ?? []);
    const text = files.get(file)[c.page - 1];
    if (text) out.push({ ...c, text });
  }
  return out;
}

/** What Claude fills in. The rest of the file is copied from the database. */
const DERIVED = {
  type: "object",
  additionalProperties: false,
  required: ["equipment", "scenario", "agent_sources", "expected_notes", "knowledge", "source_notes"],
  properties: {
    equipment: {
      type: "object",
      additionalProperties: false,
      required: ["manufacturer", "model", "family"],
      properties: {
        manufacturer: { type: "string" },
        model: { type: "string", description: "The specific model worked on, if the conversation says; else the manual's main model." },
        family: { type: "string", description: "Model family or variant the manual covers." },
      },
    },
    scenario: {
      type: "object",
      additionalProperties: false,
      required: ["reported_issue", "symptom", "root_cause", "resolution", "difficulty"],
      properties: {
        reported_issue: { type: "string" },
        symptom: { type: "string" },
        root_cause: { type: "string" },
        resolution: { type: "string" },
        difficulty: { enum: ["routine", "moderate", "hard"] },
      },
    },
    agent_sources: {
      type: "array",
      description: "For each agent turn that states something from the manual, the citations behind it.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["turn", "sources"],
        properties: {
          turn: { type: "integer" },
          sources: { type: "array", items: { type: "string" } },
        },
      },
    },
    expected_notes: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "text", "minutes"],
        properties: {
          kind: { enum: ["finding", "action", "measurement", "part", "next_step"] },
          text: { type: "string" },
          minutes: { anyOf: [{ type: "integer" }, { type: "null" }] },
        },
      },
    },
    knowledge: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["fact", "section", "page"],
        properties: {
          fact: { type: "string" },
          section: { type: "string" },
          page: { type: "string" },
        },
      },
    },
    source_notes: { type: "string" },
  },
};

const SYSTEM = `You turn a finished repair conversation between a field technician and Kamari's repair agent into a structured record. The records are used to evaluate the agent and to improve the knowledge base for each machine, so they must say only what the conversation and the manual pages actually support.

You are given the repair ticket, the technician's work notes, the conversation as numbered turns, and the pages of the service manual that the agent was shown during the conversation. Fill in:

- equipment: manufacturer, the model actually worked on (from the conversation if it names one, else the manual's main model), and the model family the manual covers.
- scenario: reported_issue as it arrived on the ticket; symptom as the technician confirmed it on site, in the manual's terms; root_cause and resolution as the conversation and notes establish them. If the conversation ended before a cause was found or a fix made, say exactly that ("Not determined in the conversation; last suspected ...") rather than guessing. difficulty: routine, moderate or hard, judged by how much diagnosis it took.
- agent_sources: for each agent turn (by its turn number) that states something from the manual pages, the citations behind it, each written "<manual title> <section>, p. <page>". Leave out agent turns that state nothing from the manual. Cite only pages you were given.
- expected_notes: the shop-log lines a technician would want from this conversation, in order: findings, measurements (with the numbers exactly as spoken), actions taken, parts (with part numbers exactly as written), and next steps. One fact per line, terse. minutes only where the technician said how long something took, else null. Take facts from what the technician reported or did, not from what the agent suggested but was never done.
- knowledge: the manual facts the conversation relied on or that settled the diagnosis, each a self-contained statement true without the conversation, with the section heading it falls under and its page. For page, use the printed page number when a page carries a printed attribute or the number is visible in the page text (for example "2-11"); otherwise write "PDF p. N" with the page number given. Only facts that appear in the pages given. Include at least one if any page is relevant.
- source_notes: where the agent said something the pages don't support or contradict, where the manual is ambiguous, or where the record had to infer something; empty string if none.`;

/** The user message for one repair. */
export function buildPrompt({ repair, notes, turns, pages, manual }) {
  let budget = MAX_MANUAL_CHARS;
  const pageText = [];
  for (const p of pages) {
    if (budget <= 0) break;
    const text = p.text.slice(0, budget);
    budget -= text.length;
    const printed = p.label ? ` printed=${JSON.stringify(p.label)}` : "";
    pageText.push(`<page manual=${JSON.stringify(p.title)} number="${p.page}"${printed}>\n${text}\n</page>`);
  }
  return [
    "<repair>",
    `equipment: ${repair.device}`,
    `category: ${repair.category}`,
    `reported issue: ${repair.issue}`,
    `status: ${repair.status}`,
    `manual on file: ${manual.title} (${manual.file})`,
    "</repair>",
    "",
    "<work_notes>",
    ...(notes.length ? notes.map((n) => `${n.text}${n.minutes ? ` (${n.minutes} min)` : ""}`) : ["(none)"]),
    "</work_notes>",
    "",
    "<conversation>",
    ...turns.map((t, i) => `<turn number="${i + 1}" role="${t.role === "user" ? "technician" : "agent"}">\n${t.text}\n</turn>`),
    "</conversation>",
    "",
    "<manual_pages>",
    ...(pageText.length ? pageText : ["(the agent was shown no manual pages)"]),
    "</manual_pages>",
  ].join("\n");
}

/** The finished file, in the eval-data schema's field order. */
export function assemble({ repair, turns, manual, derived }) {
  const sourcesByTurn = new Map(derived.agent_sources.map((s) => [s.turn, s.sources.filter(Boolean)]));
  return {
    schema_version: 1,
    id: `${slug(manual.machine)}-${slug(repair.id)}`,
    equipment: { ...derived.equipment, category: manual.category, manual: `manuals/${manual.file}` },
    scenario: derived.scenario,
    conversation: turns.map((t, i) => {
      const sources = t.role === "agent" ? sourcesByTurn.get(i + 1) : undefined;
      return { turn: i + 1, role: t.role, text: t.text, ...(sources?.length ? { sources } : {}) };
    }),
    expected_notes: derived.expected_notes
      .filter((n) => n.text.trim())
      .map((n) => ({ kind: n.kind, text: n.text, ...(n.minutes && n.minutes > 0 && n.minutes <= 1440 ? { minutes: n.minutes } : {}) })),
    knowledge: derived.knowledge
      .filter((k) => k.fact.trim())
      .map((k) => ({ fact: k.fact, source: { section: k.section || "Unspecified", page: k.page || "unknown" } })),
    ...(derived.source_notes.trim() ? { source_notes: derived.source_notes.trim() } : {}),
  };
}

/** Asks Claude for the judged fields of one record. */
async function derive(prompt) {
  const { AnthropicBedrock } = await import("@anthropic-ai/bedrock-sdk");
  const { fromNodeProviderChain } = await import("@aws-sdk/credential-providers");
  const client = new AnthropicBedrock({
    awsRegion: process.env.BEDROCK_REGION ?? process.env.AWS_REGION ?? "us-east-1",
    providerChainResolver: async () => fromNodeProviderChain(),
  });
  const response = await client.messages
    .stream({
      model: MODEL,
      max_tokens: 32000,
      system: SYSTEM,
      output_config: { effort: "high", format: { type: "json_schema", schema: DERIVED } },
      messages: [{ role: "user", content: prompt }],
    })
    .finalMessage();
  if (response.stop_reason === "refusal") throw new Error("the model declined");
  if (response.stop_reason === "max_tokens") throw new Error("the answer was cut off");
  const text = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  return JSON.parse(text);
}

/** One repair's rows, from the database. */
async function load(db, repair) {
  const [chat, notes, turns] = await Promise.all([
    db.from("chat_messages").select("role, text, turn_id, created_at").eq("repair_id", repair.id).order("created_at"),
    db.from("events").select("text, minutes, at").eq("repair_id", repair.id).eq("type", "note").order("at"),
    db.from("agent_turns").select("id, sources, messages, created_at").eq("repair_id", repair.id).order("created_at"),
  ]);
  for (const r of [chat, notes, turns]) if (r.error) throw new Error(r.error.message);
  return { repair, chat: chat.data, notes: notes.data, turns: turns.data };
}

/** Converts one repair; returns the record, or a reason it was skipped. */
export async function convert(
  { repair, chat, notes, turns: agentTurns },
  { dryRun = false, ask = derive, readPages = readCited } = {},
) {
  const turns = cleanTurns(chat);
  if (turns.length < 2) return { skipped: "no complete technician–agent exchange" };
  const titles = agentTurns.flatMap((t) => (t.sources ?? []).map((s) => s.title));
  const manual = findManual(repair.device, titles);
  if (!manual) return { skipped: `"${repair.device}" has no manual in manuals/index.json` };
  const shown = pagesShown(agentTurns);
  const pages = [...shown, ...(await readPages(pagesCited(agentTurns, shown)))];
  const prompt = buildPrompt({ repair, notes, turns, pages, manual });
  if (dryRun) return { prompt };
  const record = assemble({ repair, turns, manual, derived: await ask(prompt) });
  // The schema needs at least one manual fact; without one it isn't a usable record.
  if (record.knowledge.length === 0) return { skipped: "no manual facts came up in the conversation" };
  return { record };
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const force = args.includes("--force");
  const dryRun = args.includes("--dry-run");
  const only = flag("repair");
  const input = flag("input");

  let jobs;
  if (input) {
    jobs = [async () => JSON.parse(readFileSync(input, "utf8"))];
  } else {
    const backendUrl = process.env.AMPLIFY_BACKEND_URL;
    if (!backendUrl) throw new Error("Set AMPLIFY_BACKEND_URL (see the top of this file), or use --input.");
    if (!process.env.AWS_REGION) throw new Error("Set AWS_REGION to the backend's region, for example us-east-1.");
    const { createClient } = await import("@aws-amplifygen3/backend-client-js");
    const { fromNodeProviderChain } = await import("@aws-sdk/credential-providers");
    const db = createClient(backendUrl, { awsCredentialsProvider: fromNodeProviderChain() });
    let query = db.from("repairs").select("*");
    query = only ? query.eq("id", only) : query.eq("status", "done");
    const repairs = await query.order("created_at");
    if (repairs.error) throw new Error(repairs.error.message);
    if (only && repairs.data.length === 0) throw new Error(`No repair ${only}.`);
    jobs = repairs.data.map((r) => () => load(db, r));
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const existing = readdirSync(OUT_DIR);
  let wrote = 0;
  let failed = 0;
  for (const job of jobs) {
    const data = await job();
    const label = `${data.repair.id} (${data.repair.device})`;
    if (!force && existing.some((f) => f.endsWith(`-${slug(data.repair.id)}.json`))) {
      console.log(`skipped ${label}: already logged (use --force to redo)`);
      continue;
    }
    try {
      const result = await convert(data, { dryRun });
      if (result.skipped) console.log(`skipped ${label}: ${result.skipped}`);
      else if (result.prompt) console.log(`--- ${label}\n${SYSTEM}\n\n${result.prompt}\n`);
      else {
        const path = join(OUT_DIR, `${result.record.id}.json`);
        writeFileSync(path, `${JSON.stringify(result.record, null, 2)}\n`);
        console.log(`wrote ${path}`);
        wrote++;
      }
    } catch (e) {
      console.error(`failed ${label}: ${e.message}`);
      failed++;
    }
  }
  if (wrote) console.log(`\n${wrote} written. Check them with the commands at the top of this file.`);
  process.exit(failed ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
