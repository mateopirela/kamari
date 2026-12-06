/**
 * Turns a finished repair conversation into a diagnostic-conversation record,
 * the format of the evals in eval-data/ (see eval-data/GUIDE.md), and stores it
 * in the conversation_logs table.
 *
 * The conversation is copied word for word from chat_messages. Claude on
 * Amazon Bedrock fills in what has to be judged: the scenario, which manual
 * pages each agent reply drew on, the notes a technician would log, and the
 * manual facts that came up. It is given only the manual pages the agent was
 * shown, so every fact traces to a page.
 *
 * Server only (route handlers and scripts): no "@/..." imports here, so
 * scripts/log-conversations.mjs can load this file directly.
 */
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import type { createClient } from "@aws-amplifygen3/backend-client-js";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import CATALOG from "../../agents/technician/src/technician/catalog.json" with { type: "json" };
import MANUALS from "../../manuals/index.json" with { type: "json" };

type Db = ReturnType<typeof createClient>;
/* eslint-disable @typescript-eslint/no-explicit-any -- untyped Data API rows */
type Row = Record<string, any>;

export const LOG_MODEL =
  process.env.LOG_MODEL_ID ??
  process.env.BEDROCK_MODEL_ID ??
  process.env.AI_MODEL_ID ??
  "us.anthropic.claude-opus-5-5";
/** Characters of manual text sent per conversation; a dense page is about 5,000. */
const MAX_MANUAL_CHARS = 200_000;
/** Placeholder replies written while no model was connected (as in /api/agent). */
const STAND_IN = /knowledge-base lookup only|here is what the knowledge base has/;

interface Manual {
  file: string;
  machine: string;
  title: string;
  category: string;
  source: string;
}
const manuals = MANUALS as Record<string, Omit<Manual, "file">>;
const catalog = CATALOG as { filename: string; title: string }[];

export type Rating = "helpful" | "not_helpful";
export interface Turn {
  role: "user" | "agent";
  text: string;
  /** The agent_turns rows behind an agent turn, which carry the technician's rating. */
  turnIds: string[];
}
export interface Page {
  title: string;
  page: number;
  text: string;
  /** The printed page number, when the agent reported it. */
  label?: string | null;
}
/** One repair's rows, as the tables hold them. */
export interface RepairData {
  repair: Row;
  chat: Row[];
  notes: Row[];
  turns: Row[];
}
/** What Claude fills in; the rest of the record is copied. */
export interface Derived {
  equipment: { manufacturer: string; model: string; family: string };
  scenario: {
    reported_issue: string;
    symptom: string;
    root_cause: string;
    resolution: string;
    difficulty: "routine" | "moderate" | "hard";
  };
  agent_sources: { turn: number; sources: string[] }[];
  expected_notes: {
    kind: "finding" | "action" | "measurement" | "part" | "next_step";
    text: string;
    minutes: number | null;
  }[];
  knowledge: { fact: string; section: string; page: string }[];
  source_notes: string;
}
export type LogRecord = ReturnType<typeof assemble>;

export const slug = (s: unknown) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** The file in manuals/ a document title refers to, under either agent's naming. */
export function fileForTitle(title: string): string | null {
  const listed = Object.keys(manuals).find((f) => manuals[f].title === title);
  return listed ?? catalog.find((c) => c.title === title && manuals[c.filename])?.filename ?? null;
}

/** The manual in manuals/ for this repair: by machine name, else by a retrieved document's title. */
export function findManual(device: string, retrievedTitles: string[] = []): Manual | null {
  const byMachine = Object.keys(manuals).find((f) => manuals[f].machine === device);
  const file = byMachine ?? retrievedTitles.map(fileForTitle).find((f): f is string => !!f);
  return file ? { file, ...manuals[file] } : null;
}

/**
 * The transcript as alternating technician/agent turns: stand-in replies
 * dropped, back-to-back messages from one side joined, and it starts with the
 * technician and ends with the agent.
 */
export function cleanTurns(chat: Row[]): Turn[] {
  const turns: Turn[] = [];
  for (const m of chat) {
    const text = String(m.text ?? "").trim();
    if (!text || (m.role === "agent" && STAND_IN.test(text))) continue;
    const last = turns.at(-1);
    if (last && last.role === m.role) {
      last.text += `\n\n${text}`;
      if (m.turn_id) last.turnIds.push(m.turn_id);
    } else turns.push({ role: m.role, text, turnIds: m.turn_id ? [m.turn_id] : [] });
  }
  while (turns[0]?.role === "agent") turns.shift();
  while (turns.at(-1)?.role === "user") turns.pop();
  return turns;
}

/** Each agent_turns id's rating, from the rows that have one. */
export const ratingsById = (agentTurns: Row[]) =>
  new Map<string, number>(agentTurns.filter((t) => t.id && t.rating).map((t) => [t.id, t.rating]));

/** A turn's rating: not_helpful when any reply in it was rated down, helpful when one was rated up. */
export function ratingOf(turn: Turn, ratings: Map<string, number>): Rating | undefined {
  if (turn.role !== "agent") return undefined;
  const given = turn.turnIds.map((id) => ratings.get(id)).filter((r) => r === 1 || r === -1);
  if (given.includes(-1)) return "not_helpful";
  return given.includes(1) ? "helpful" : undefined;
}

/** The manual pages the agent was shown, read back out of the briefings logged in agent_turns. */
export function pagesShown(agentTurns: Row[]): Page[] {
  const seen = new Map<string, Page>();
  for (const t of agentTurns) {
    const first = t.messages?.[0];
    const briefing = typeof first?.content === "string" ? first.content : "";
    for (const d of briefing.matchAll(/<document title=("(?:[^"\\]|\\.)*")[^>]*>([\s\S]*?)<\/document>/g)) {
      const title = JSON.parse(d[1]) as string;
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
 * logs only its citations.
 */
export function pagesCited(agentTurns: Row[], shown: Page[] = []): Omit<Page, "text">[] {
  const have = new Set(shown.map((p) => `${p.title}#${p.page}`));
  const cited = new Map<string, Omit<Page, "text">>();
  const add = (title: string, page: number, label: string | null = null) => {
    const key = `${title}#${page}`;
    if (!title || !Number.isInteger(page) || have.has(key)) return;
    if (!cited.has(key) || (label && !cited.get(key)!.label)) cited.set(key, { title, page, label });
  };
  for (const t of agentTurns) {
    const reply = t.messages?.[1]?.content;
    const sources = reply && typeof reply === "object" && Array.isArray(reply.sources) ? reply.sources : [];
    for (const s of sources) add(s.title, s.pdf_page, s.page_label);
    for (const s of t.sources ?? []) for (const page of s.pages ?? []) add(s.title, page);
  }
  return [...cited.values()];
}

/** Fills in cited pages' text from the knowledge base; pages it doesn't hold are dropped. */
export async function readCitedPages(db: Db, cited: Omit<Page, "text">[]): Promise<Page[]> {
  const out: Page[] = [];
  const docIds = new Map<string, string | null>();
  for (const c of cited) {
    const file = fileForTitle(c.title);
    if (!file) continue;
    if (!docIds.has(file)) {
      const doc = await db.from("docs").select("id").eq("file_name", file).limit(1);
      docIds.set(file, ((doc.data as Row[] | null) ?? [])[0]?.id ?? null);
    }
    const docId = docIds.get(file);
    if (!docId) continue;
    const page = await db.from("doc_pages").select("content").eq("doc_id", docId).eq("page", c.page).limit(1);
    const text = ((page.data as Row[] | null) ?? [])[0]?.content;
    if (text) out.push({ ...c, text: String(text) });
  }
  return out;
}

/** The JSON Schema Claude answers in. */
const DERIVED_SCHEMA = {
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
        properties: { turn: { type: "integer" }, sources: { type: "array", items: { type: "string" } } },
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
        properties: { fact: { type: "string" }, section: { type: "string" }, page: { type: "string" } },
      },
    },
    source_notes: { type: "string" },
  },
};

export const SYSTEM = `You turn a finished repair conversation between a field technician and Kamari's repair agent into a structured record. The records are used to evaluate the agent and to improve the knowledge base for each machine, so they must say only what the conversation and the manual pages actually support.

You are given the repair ticket, the technician's work notes, the conversation as numbered turns, and the pages of the service manual that the agent was shown during the conversation. Fill in:

- equipment: manufacturer, the model actually worked on (from the conversation if it names one, else the manual's main model), and the model family the manual covers.
- scenario: reported_issue as it arrived on the ticket; symptom as the technician confirmed it on site, in the manual's terms; root_cause and resolution as the conversation and notes establish them. If the conversation ended before a cause was found or a fix made, say exactly that ("Not determined in the conversation; last suspected ...") rather than guessing. difficulty: routine, moderate or hard, judged by how much diagnosis it took.
- agent_sources: for each agent turn (by its turn number) that states something from the manual pages, the citations behind it, each written "<manual title> <section>, p. <page>". Leave out agent turns that state nothing from the manual. Cite only pages you were given.
- expected_notes: the shop-log lines a technician would want from this conversation, in order: findings, measurements (with the numbers exactly as spoken), actions taken, parts (with part numbers exactly as written), and next steps. One fact per line, terse. minutes only where the technician said how long something took, else null. Take facts from what the technician reported or did, not from what the agent suggested but was never done.
- knowledge: the manual facts the conversation relied on or that settled the diagnosis, each a self-contained statement true without the conversation, with the section heading it falls under and its page. For page, use the printed page number when a page carries a printed attribute or the number is visible in the page text (for example "2-11"); otherwise write "PDF p. N" with the page number given. Only facts that appear in the pages given. Include at least one if any page is relevant.
- source_notes: where the agent said something the pages don't support or contradict, where the manual is ambiguous, or where the record had to infer something; empty string if none. Some agent turns carry the technician's rating; where one was rated not helpful, say what was wrong with it if the conversation or the pages show it.`;

/** The user message for one repair. */
export function buildPrompt(args: {
  repair: Row;
  notes: Row[];
  turns: Turn[];
  pages: Page[];
  manual: Manual;
  ratings?: Map<string, number>;
}) {
  const { repair, notes, turns, pages, manual, ratings = new Map() } = args;
  let budget = MAX_MANUAL_CHARS;
  const pageText: string[] = [];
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
    ...turns.map((t, i) => {
      const rating = ratingOf(t, ratings);
      const rated = rating ? ` technician_rated="${rating === "helpful" ? "helpful" : "not helpful"}"` : "";
      return `<turn number="${i + 1}" role="${t.role === "user" ? "technician" : "agent"}"${rated}>\n${t.text}\n</turn>`;
    }),
    "</conversation>",
    "",
    "<manual_pages>",
    ...(pageText.length ? pageText : ["(the agent was shown no manual pages)"]),
    "</manual_pages>",
  ].join("\n");
}

/** The finished record, in the eval schema's field order. */
export function assemble(args: {
  repair: Row;
  turns: Turn[];
  manual: Manual;
  derived: Derived;
  ratings?: Map<string, number>;
}) {
  const { repair, turns, manual, derived, ratings = new Map() } = args;
  const sourcesByTurn = new Map(derived.agent_sources.map((s) => [s.turn, s.sources.filter(Boolean)]));
  const notes = derived.expected_notes.filter((n) => n.text.trim());
  const knowledge = derived.knowledge.filter((k) => k.fact.trim());
  const sourceNotes = derived.source_notes.trim();
  return {
    schema_version: 1 as const,
    id: `${slug(manual.machine)}-${slug(repair.id)}`,
    equipment: { ...derived.equipment, category: manual.category, manual: `manuals/${manual.file}` },
    scenario: derived.scenario,
    conversation: turns.map((t, i) => {
      const sources = t.role === "agent" ? sourcesByTurn.get(i + 1) : undefined;
      const rating = ratingOf(t, ratings);
      return {
        turn: i + 1,
        role: t.role,
        text: t.text,
        ...(sources?.length ? { sources } : {}),
        ...(rating ? { rating } : {}),
      };
    }),
    expected_notes: notes.map((n) => ({
      kind: n.kind,
      text: n.text,
      ...(n.minutes && n.minutes > 0 && n.minutes <= 1440 ? { minutes: n.minutes } : {}),
    })),
    knowledge: knowledge.map((k) => ({
      fact: k.fact,
      source: { section: k.section || "Unspecified", page: k.page || "unknown" },
    })),
    ...(sourceNotes ? { source_notes: sourceNotes } : {}),
  };
}

let client: AnthropicBedrock | undefined;
const bedrock = () =>
  (client ??= new AnthropicBedrock({
    awsRegion: process.env.BEDROCK_REGION ?? process.env.AWS_REGION ?? "us-east-1",
    providerChainResolver: async () => fromNodeProviderChain(),
  }));

/** Asks Claude for the judged fields of one record. */
export async function derive(prompt: string): Promise<Derived> {
  const response = await bedrock()
    .messages.stream({
      model: LOG_MODEL,
      max_tokens: 32000,
      system: SYSTEM,
      output_config: { effort: "high", format: { type: "json_schema", schema: DERIVED_SCHEMA } },
      messages: [{ role: "user", content: prompt }],
    })
    .finalMessage();
  if (response.stop_reason === "refusal") throw new Error("the model declined");
  if (response.stop_reason === "max_tokens") throw new Error("the answer was cut off");
  const text = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  return JSON.parse(text) as Derived;
}

/** One repair's chat, notes and logged agent turns. */
export async function loadRepairData(db: Db, repair: Row): Promise<RepairData> {
  const [chat, notes, turns] = await Promise.all([
    db.from("chat_messages").select("role, text, turn_id, created_at").eq("repair_id", repair.id).order("created_at"),
    db.from("events").select("text, minutes, at").eq("repair_id", repair.id).eq("type", "note").order("at"),
    db.from("agent_turns").select("id, rating, sources, messages, created_at").eq("repair_id", repair.id).order("created_at"),
  ]);
  for (const r of [chat, notes, turns]) if (r.error) throw new Error(r.error.message);
  return { repair, chat: chat.data as Row[], notes: notes.data as Row[], turns: turns.data as Row[] };
}

export type ConvertResult =
  | { skipped: string }
  | { prompt: string }
  | { record: LogRecord; manual: Manual; chatCount: number };

/** Converts one repair: the record, the prompt (dryRun), or why it was skipped. */
export async function convert(
  { repair, chat, notes, turns: agentTurns }: RepairData,
  {
    dryRun = false,
    ask = derive,
    readPages,
  }: {
    dryRun?: boolean;
    ask?: (prompt: string) => Promise<Derived>;
    readPages: (cited: Omit<Page, "text">[]) => Promise<Page[]>;
  },
): Promise<ConvertResult> {
  const turns = cleanTurns(chat);
  if (turns.length < 2) return { skipped: "no complete technician–agent exchange" };
  const titles = agentTurns.flatMap((t) => (t.sources ?? []).map((s: Row) => String(s.title)));
  const manual = findManual(repair.device, titles);
  if (!manual) return { skipped: `"${repair.device}" has no manual in manuals/index.json` };
  const shown = pagesShown(agentTurns);
  const pages = [...shown, ...(await readPages(pagesCited(agentTurns, shown)))];
  const ratings = ratingsById(agentTurns);
  const prompt = buildPrompt({ repair, notes, turns, pages, manual, ratings });
  if (dryRun) return { prompt };
  const record = assemble({ repair, turns, manual, derived: await ask(prompt), ratings });
  // The schema needs at least one manual fact; without one it isn't a usable record.
  if (record.knowledge.length === 0) return { skipped: "no manual facts came up in the conversation" };
  return { record, manual, chatCount: chat.length };
}

/** The record's conversation with each agent turn's rating set from the current ratings. */
export function withRatings(record: LogRecord, turns: Turn[], ratings: Map<string, number>): LogRecord {
  return {
    ...record,
    conversation: record.conversation.map((entry, i) => {
      const { rating: _old, ...rest } = entry as typeof entry & { rating?: Rating };
      void _old;
      const rating = turns[i] ? ratingOf(turns[i], ratings) : undefined;
      return rating ? { ...rest, rating } : rest;
    }),
  };
}

/**
 * Logs one repair unless its newest log was made from the same conversation
 * with the same ratings. When only the ratings changed, the newest record is
 * copied with the new ratings, without asking the model again.
 * Returns the new row's id, or why nothing was written.
 */
export async function logRepair(
  db: Db,
  repair: Row,
  { force = false, ask }: { force?: boolean; ask?: (prompt: string) => Promise<Derived> } = {},
): Promise<{ id: string; logId: string } | { skipped: string }> {
  const data = await loadRepairData(db, repair);
  if (!force) {
    const last = await db
      .from("conversation_logs")
      .select("log_id, machine, manual, model, chat_count, record")
      .eq("repair_id", repair.id)
      .order("created_at", { ascending: false })
      .limit(1);
    if (last.error) throw new Error(last.error.message);
    const prev = ((last.data as Row[]) ?? [])[0];
    if (prev?.chat_count === data.chat.length) {
      const record = withRatings(prev.record as LogRecord, cleanTurns(data.chat), ratingsById(data.turns));
      if (JSON.stringify(record) === JSON.stringify(prev.record))
        return { skipped: "already logged, and the conversation and ratings haven't changed" };
      const saved = await db
        .from("conversation_logs")
        .insert({
          repair_id: repair.id,
          log_id: prev.log_id,
          schema_version: record.schema_version,
          machine: prev.machine,
          manual: prev.manual,
          model: prev.model,
          chat_count: prev.chat_count,
          record,
        })
        .select("id")
        .single();
      if (saved.error) throw new Error(saved.error.message);
      return { id: (saved.data as Row).id, logId: prev.log_id };
    }
  }
  const result = await convert(data, { ask, readPages: (cited) => readCitedPages(db, cited) });
  if ("skipped" in result) return result;
  if (!("record" in result)) return { skipped: "dry run" };
  const saved = await db
    .from("conversation_logs")
    .insert({
      repair_id: repair.id,
      log_id: result.record.id,
      schema_version: result.record.schema_version,
      machine: result.manual.machine,
      manual: result.record.equipment.manual,
      model: LOG_MODEL,
      chat_count: result.chatCount,
      record: result.record,
    })
    .select("id")
    .single();
  if (saved.error) throw new Error(saved.error.message);
  return { id: (saved.data as Row).id, logId: result.record.id };
}
