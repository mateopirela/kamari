import { searchKnowledge } from "@/lib/agent";
import { answer } from "@/lib/agent-server";
import type { KnowledgeDoc, Repair } from "@/lib/data";
import { callerDb } from "@/lib/db-server";
import { refuse } from "@/lib/percia-auth";

const fail = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status });

const MAX_IMAGES = 4;
const MAX_HISTORY = 30;
/** Pages of stored files given to the agent per question, and how much of each. */
const MAX_PAGES = 6;
const MAX_PAGE_CHARS = 6000;

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped Data API rows */
type Row = Record<string, any>;

/**
 * One turn with the repair agent. Members only: every call spends model usage.
 * The repair, notes, documents and earlier turns are read from the database as
 * the caller, so row level security decides what the agent may see.
 */
export async function POST(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;

  const body = (await request.json().catch(() => null)) as {
    repairId?: unknown;
    question?: unknown;
    images?: unknown;
  } | null;
  const repairId = typeof body?.repairId === "string" ? body.repairId : "";
  const question = typeof body?.question === "string" ? body.question.trim().slice(0, 4000) : "";
  const images = Array.isArray(body?.images)
    ? body.images.filter((x): x is string => typeof x === "string").slice(0, MAX_IMAGES)
    : [];
  if (!repairId || (!question && images.length === 0))
    return fail(400, "invalid_request", "A repair and a question or photo are required.");

  const db = callerDb(request);

  const [repairRes, docsRes, notesRes, chatRes] = await Promise.all([
    db.from("repairs").select("*").eq("id", repairId).maybeSingle(),
    db.from("docs").select("*"),
    db.from("events").select("actor, text, at").eq("repair_id", repairId).eq("type", "note").order("at"),
    db.from("chat_messages").select("role, text, created_at").eq("repair_id", repairId).order("created_at"),
  ]);
  if (repairRes.error || docsRes.error || notesRes.error || chatRes.error)
    return fail(502, "data_unavailable", "The repair couldn't be loaded.");
  const row = repairRes.data as Row | null;
  if (!row) return fail(404, "not_found", "That repair doesn't exist.");

  const repair: Repair = {
    id: row.id,
    device: row.device,
    category: row.category,
    customer: row.customer,
    issue: row.issue,
    priority: row.priority,
    status: row.status,
    technicianId: row.technician_id,
    dueDate: row.due_date,
    createdAt: row.created_at,
    images: [],
  };
  const docs: KnowledgeDoc[] = (docsRes.data as Row[]).map((d) => ({
    id: d.id,
    title: d.title,
    kind: d.kind,
    category: d.category,
    source: d.source,
    addedAt: d.added_at,
    ...(d.content ? { content: d.content } : {}),
    ...(d.s3_key ? { fileName: d.file_name ?? "document" } : {}),
    ...(d.page_count != null ? { pageCount: d.page_count } : {}),
  }));
  const byTitle = searchKnowledge(docs, repair, question, 5);

  // What the stored files actually say: the pages that best match the
  // equipment, the reported issue and this question.
  const pagesRes = await db.rpc("search_doc_pages", {
    question: `${repair.device} ${repair.issue} ${question}`.slice(0, 2000),
    equipment_category: repair.category,
    max_results: MAX_PAGES,
  });
  if (pagesRes.error) console.error("Document page search failed", pagesRes.error);
  const excerpts: Record<string, { page: number; text: string }[]> = {};
  for (const p of (pagesRes.data as Row[] | null) ?? [])
    (excerpts[p.doc_id] ??= []).push({ page: p.page, text: String(p.content).slice(0, MAX_PAGE_CHARS) });
  const found = [
    ...docs.filter((d) => excerpts[d.id]),
    ...byTitle.filter((d) => !excerpts[d.id]),
  ];

  // The browser saves the technician's message before calling, so the newest
  // user turn in the table is this one: leave it out of the history.
  // Skip the stand-in replies written while no model was connected.
  const standIn = /knowledge-base lookup only|here is what the knowledge base has/;
  const turns = (chatRes.data as Row[]).filter(
    (m) => m.text && !(m.role === "agent" && standIn.test(m.text)),
  );
  const last = turns[turns.length - 1];
  if (last?.role === "user" && last.text === question) turns.pop();

  const result = await answer({
    repair,
    notes: (notesRes.data as Row[]).map((n) => ({ actor: n.actor, text: n.text })),
    docs: found,
    excerpts,
    history: turns.slice(-MAX_HISTORY).map((m) => ({ role: m.role, text: m.text })),
    question,
    images,
  });

  // Every call is kept, failed ones too, for evaluating and training the agent.
  // The transcript the app shows is chat_messages; a failed write here must
  // not cost the technician their answer.
  const { log } = result;
  const logged = await db
    .from("agent_turns")
    .insert({
      repair_id: repair.id,
      question,
      image_count: images.length,
      model: log.model,
      system_sha: log.systemSha,
      repair: row,
      messages: log.messages,
      sources: found.map((d) => ({
        id: d.id,
        title: d.title,
        pages: (excerpts[d.id] ?? []).map((p) => p.page),
      })),
      reply: result.ok ? result.text : null,
      stop_reason: log.stopReason,
      error_code: result.ok ? null : result.code,
      input_tokens: log.inputTokens,
      output_tokens: log.outputTokens,
      cache_read_tokens: log.cacheReadTokens,
      latency_ms: log.latencyMs,
    })
    .select("id")
    .single();
  if (logged.error) console.error("Agent turn was not logged", logged.error);

  if (!result.ok) return fail(result.status, result.code, result.message);
  return Response.json({
    text: result.text,
    sources: found.map((d) => d.id),
    turnId: (logged.data as Row | null)?.id ?? null,
  });
}
