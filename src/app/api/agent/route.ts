import { searchKnowledge } from "@/lib/agent";
import { answer, type AgentResult } from "@/lib/agent-server";
import type { KnowledgeDoc, Repair } from "@/lib/data";
import { callerDb } from "@/lib/db-server";
import { refuse } from "@/lib/percia-auth";
import { hybridEnabled } from "@/lib/manual-index";
import { retrieveManuals } from "@/lib/manual-retrieval";
import { docStorageConfigured, docUrl } from "@/lib/docs-server";
import {
  askTechnician,
  loadCatalog,
  mapSourcesToDocs,
  resolveEquipment,
  shouldUseTechnician,
  technicianConfigured,
  type TechnicianSource,
} from "@/lib/technician-agent";

const fail = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status });

const MAX_IMAGES = 4;
const MAX_HISTORY = 30;
/* eslint-disable @typescript-eslint/no-explicit-any -- untyped Data API rows */
type Row = Record<string, any>;

/**
 * One turn with the repair agent. Members only: every call spends model usage.
 * The repair, notes, documents and earlier turns are read from the database as
 * the caller, so row level security decides what the agent may see.
 *
 * When the repair's equipment matches the TechnicianAgent PDF catalog, the
 * evidence-grounded Python agent answers first. Bedrock remains the fallback
 * for unmatched equipment, photo-only turns, and hard Technician failures.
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

  // The browser saves the technician's message before calling, so the newest
  // user turn in the table is this one: leave it out of the history.
  // Skip the stand-in replies written while no model was connected.
  const standIn = /knowledge-base lookup only|here is what the knowledge base has/;
  const turns = (chatRes.data as Row[]).filter(
    (m) => m.text && !(m.role === "agent" && standIn.test(m.text)),
  );
  const last = turns[turns.length - 1];
  if (last?.role === "user" && last.text === question) turns.pop();

  const notes = (notesRes.data as Row[]).map((n) => ({ actor: n.actor, text: n.text as string }));
  const history = turns.slice(-MAX_HISTORY).map((m) => ({
    role: m.role as "user" | "agent",
    text: m.text as string,
  }));

  // Observations for TechnicianAgent: prior user messages and work notes only.
  const observations = [
    ...notes.map((n) => n.text),
    ...history.filter((m) => m.role === "user").map((m) => m.text),
  ]
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(-8);

  const equipment = resolveEquipment(repair.device, loadCatalog());
  const useHybrid = hybridEnabled();
  // Retrieve once, as the signed-in caller, before choosing the answer model.
  const retrieval = await retrieveManuals(db, {
    query: [question, repair.device, repair.issue, ...observations.slice(-2)]
      .join("\n").slice(0, 2000),
    category: repair.category,
    equipment: useHybrid ? equipment : null,
    docs,
  });
  if (useHybrid) {
    console.info("Manual retrieval", {
      mode: retrieval.mode, documents: Object.keys(retrieval.excerpts).length,
      evidencePages: retrieval.evidence.length,
    });
    const links = new Map<string, string>();
    if (docStorageConfigured()) {
      await Promise.all([...new Set(retrieval.evidence.map((e) => e.document_id))].map(async (id) => {
        // These rows were already read as the caller: signing cannot widen access.
        const source = (docsRes.data as Row[]).find((d) => d.id === id);
        if (source?.s3_key) {
          try { links.set(id, await docUrl(source.s3_key, source.file_name ?? "document")); }
          catch { console.warn("Manual PDF link unavailable"); }
        }
      }));
    }
    for (const evidence of retrieval.evidence) {
      const url = links.get(evidence.document_id);
      if (url) evidence.document_url = `${url}#page=${evidence.pdf_page}`;
    }
  }
  let result: AgentResult | null = null;
  let sourceIds: string[] = [];
  let loggedSources: { id: string; title: string; pages: number[] }[] = [];
  let technicianSources: TechnicianSource[] = [];

  if (
    technicianConfigured() &&
    shouldUseTechnician({ equipment, question, imageCount: images.length }) &&
    equipment
  ) {
    const tech = await askTechnician({
      repairId: repair.id,
      device: repair.device,
      issue: repair.issue,
      question,
      observations,
      equipment,
      ...(useHybrid ? {
        knowledge: {
          status: retrieval.mode === "unavailable" ? "failed" as const :
            retrieval.evidence.length ? "ready" as const : "missing" as const,
          evidence: retrieval.evidence,
        },
      } : {}),
    });
    technicianSources = tech.technicianSources;
    if (tech.ok) {
      result = tech;
      sourceIds = mapSourcesToDocs(tech.technicianSources, docs);
      loggedSources = tech.technicianSources.map((s) => ({
        id: s.evidence_id,
        title: s.title,
        pages: [s.pdf_page],
      }));
    } else if (
      // Hard failure only — real abstentions/clarifications come back ok:true.
      tech.code === "unreachable" ||
      tech.code === "dependency_unavailable" ||
      tech.code === "retrieval_failed" ||
      tech.status >= 500
    ) {
      // Fall through to Bedrock below.
      result = null;
    } else {
      result = tech;
      sourceIds = mapSourcesToDocs(tech.technicianSources, docs);
      loggedSources = tech.technicianSources.map((s) => ({
        id: s.evidence_id,
        title: s.title,
        pages: [s.pdf_page],
      }));
    }
  }

  if (!result) {
    // Never smuggle another model's content in through a title-search fallback.
    const byTitle = useHybrid && equipment ? [] : searchKnowledge(docs, repair, question, 5);
    const excerpts = retrieval.excerpts;
    const found = [
      ...docs.filter((d) => excerpts[d.id]),
      ...byTitle.filter((d) => !excerpts[d.id]),
    ];

    result = await answer({
      repair,
      notes,
      docs: found,
      excerpts,
      history,
      question,
      images,
    });
    sourceIds = found.map((d) => d.id);
    loggedSources = found.map((d) => ({
      id: d.id,
      title: d.title,
      pages: (excerpts[d.id] ?? []).map((p) => p.page),
    }));
  }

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
      sources: loggedSources.length
        ? loggedSources
        : technicianSources.map((s) => ({
            id: s.evidence_id,
            title: s.title,
            pages: [s.pdf_page],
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
    sources: sourceIds,
    turnId: (logged.data as Row | null)?.id ?? null,
  });
}
