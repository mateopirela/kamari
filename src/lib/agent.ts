import type { ChatMessage, KnowledgeDoc, Repair } from "./data";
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

/**
 * Integration point for the repair agent.
 *
 * Today this only looks things up in the knowledge base; it does not reason
 * about the fault or look at the photos. Replace the body with a call to the
 * real agent: the workspace only depends on AgentRequest and AgentReply.
 */
export async function askAgent(req: AgentRequest): Promise<AgentReply> {
  await new Promise((r) => setTimeout(r, 500));
  const found = searchKnowledge(req.docs, req.repair, req.question);
  const parts: string[] = [];

  if (req.images.length)
    parts.push(
      `Got your ${req.images.length === 1 ? "photo" : `${req.images.length} photos`} and saved ${req.images.length === 1 ? "it" : "them"} to this repair.`,
    );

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

  parts.push(
    "The reasoning agent isn't connected yet, so this is a knowledge-base lookup only. I can't diagnose the fault or read photos.",
  );
  return { text: parts.join("\n\n"), sources: found.map((d) => d.id) };
}
