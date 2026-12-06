import type { ChatMessage, KnowledgeDoc, Repair } from "./data";
import { authHeader } from "./backend";
import { DOC_KIND_LABEL } from "./data";

export interface AgentRequest {
  repair: Repair;
  /** The technician's new message. */
  question: string;
  /** Photos attached to this message (JPEG data URLs). */
  images: string[];
  /** Earlier messages in this repair's conversation. */
  history: ChatMessage[];
  /** The whole knowledge base. */
  docs: KnowledgeDoc[];
}

export interface AgentReply {
  text: string;
  /** IDs of the knowledge-base documents the answer drew on. */
  sources: string[];
  /** The logged model call behind this reply; absent for a fallback lookup. */
  turnId?: string;
}

const STOPWORDS = new Set(
  "the and for with not are was but what which that this from have has how why can may might need you your its into out about find does did after before when then them they there here been were will would could should also just only than".split(" "),
);

const tokens = (s: string) =>
  s.toLowerCase().match(/[a-z0-9]+/g)?.filter((t) => t.length > 2 && !STOPWORDS.has(t)) ?? [];

/**
 * Keyword search over the knowledge base, ranked for one repair.
 * Matches on the document's title, category and text; the technician's own
 * words count double, and documents for the same equipment category get a boost.
 */
export function searchKnowledge(
  docs: KnowledgeDoc[],
  repair: Repair,
  query = "",
  limit = 3,
): KnowledgeDoc[] {
  const asked = new Set(tokens(query));
  const context = new Set(tokens(`${repair.device} ${repair.issue}`));
  return docs
    .map((doc) => {
      const haystack = new Set(tokens(`${doc.title} ${doc.category} ${doc.content ?? ""}`));
      let score = doc.category === repair.category ? 3 : 0;
      for (const t of asked) if (haystack.has(t)) score += 2;
      for (const t of context) if (haystack.has(t)) score += 1;
      return { doc, score };
    })
    // A same-category document, or at least two distinct hits on the question.
    .filter((x) => x.score >= 3)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.doc);
}

/** Knowledge-base lookup only: what the agent falls back to when the model can't answer. */
function lookup(req: AgentRequest, why: string): AgentReply {
  const found = searchKnowledge(req.docs, req.repair, req.question);
  const parts: string[] = [why];
  if (found.length) {
    parts.push(
      `In the knowledge base, these look relevant to the ${req.repair.device}:\n` +
        found.map((d) => `• ${d.title} (${DOC_KIND_LABEL[d.kind]}, ${d.source})`).join("\n"),
    );
    for (const d of found)
      if (d.content) parts.push(`From "${d.title}" by ${d.source}:\n${d.content}`);
  } else {
    parts.push("Nothing in the knowledge base matches this repair yet.");
  }
  return { text: parts.join("\n\n"), sources: found.map((d) => d.id) };
}

/**
 * Asks the repair agent (Claude, through /api/agent) about one repair. The
 * server reads the repair, its notes, the knowledge base and the earlier turns
 * itself; the browser sends only the new message and its photos.
 *
 * If the model can't answer, the reply is a plain knowledge-base lookup that
 * says so, so the technician is never left with nothing.
 */
export async function askAgent(req: AgentRequest): Promise<AgentReply> {
  try {
    const res = await fetch("/api/agent", {
      method: "POST",
      headers: { ...(await authHeader()), "content-type": "application/json" },
      body: JSON.stringify({
        repairId: req.repair.id,
        question: req.question,
        images: req.images,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      text?: string;
      sources?: string[];
      turnId?: string | null;
      error?: { code?: string; message?: string };
    };
    if (res.ok && body.text)
      return {
        text: body.text,
        sources: body.sources ?? [],
        ...(body.turnId ? { turnId: body.turnId } : {}),
      };
    if (body.error?.code === "refused") return { text: body.error.message ?? "", sources: [] };
    return lookup(
      req,
      body.error?.code === "model_unavailable"
        ? "The AI agent isn't switched on for this workspace yet, so here is what the knowledge base has."
        : "The AI agent couldn't answer just now, so here is what the knowledge base has.",
    );
  } catch {
    return lookup(req, "The AI agent couldn't be reached, so here is what the knowledge base has.");
  }
}
