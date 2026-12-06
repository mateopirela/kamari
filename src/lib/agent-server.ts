/**
 * The repair agent: OpenAI when OPENAI_API_KEY is set (see agent-openai.ts),
 * otherwise Claude on Amazon Bedrock, answering one technician message
 * with the repair, its work notes and the matching knowledge-base documents as
 * context. Only import this from route handlers.
 *
 *   AI_MODEL_ID     optional; a Bedrock inference-profile id. BEDROCK_MODEL_ID
 *                   (set by a pinned Amplify Bedrock integration) wins.
 *   BEDROCK_REGION  set by the Amplify Bedrock integration; else AWS_REGION.
 */
import { createHash } from "node:crypto";
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import Anthropic from "@anthropic-ai/sdk";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import {
  OPENAI_MODEL,
  completeOpenAi,
  openAiConfigured,
  type OpenAiMessage,
  type OpenAiPart,
} from "./agent-openai";
import { DOC_KIND_LABEL, type KnowledgeDoc, type Repair } from "./data";

const MODEL =
  process.env.BEDROCK_MODEL_ID ?? process.env.AI_MODEL_ID ?? "us.anthropic.claude-opus-5-5";

let client: AnthropicBedrock | undefined;
const bedrock = () =>
  (client ??= new AnthropicBedrock({
    awsRegion: process.env.BEDROCK_REGION ?? process.env.AWS_REGION ?? "us-east-1",
    // The environment's role when deployed; your own AWS login locally.
    providerChainResolver: async () => fromNodeProviderChain(),
  }));

// Kept byte-stable so it can be cached; everything that varies goes in messages.
const SYSTEM = `You are the repair assistant inside Kamari, an app used by technicians who repair commercial kitchen equipment: ovens, refrigeration, ice machines, fryers, dishwashers and their control boards. You are talking with a working technician at the bench or on site, often hands-busy, and your reply is usually read aloud to them.

Each conversation is about one repair. The first user message carries that repair's details, the technician's own work notes so far, and documents retrieved from the company's knowledge base. Later messages are the technician talking to you, sometimes with photos of the equipment.

The repair details are the ticket as the customer or dispatcher reported it. They tell you what the job is, not what the technician has found, which checks they have already done, or what they want from you right now. The technician is standing in front of the machine and knows far more about its current state than the ticket does, so find out from them before you advise.

Starting the conversation:
- When the technician greets you, checks that you are there, or says something general such as "help me with this", do not begin troubleshooting. Answer in a sentence or two: say hello, name the job you have on file in a few words so they know you have it, and ask what they are seeing or where they have got to. Then stop and wait for their answer.
- Do not assume the reported issue is what they are asking about, or that they are starting from scratch. They may have diagnosed it already and want only a part number, a manual page or a second opinion.
- When you need information, ask one question at a time: the one whose answer would most change what you say next. A list of questions is hard to answer by voice with both hands busy.
- Once they have told you what they see or what they need, help straight away. If you have enough for a useful next step, give it instead of asking more.

How to help:
- Work the problem like an experienced colleague. Reason from what the technician tells you, the symptoms, error codes and photos to the most likely causes, and tell the technician what to check first and what result would confirm or rule it out. If one specific fact would change your answer, ask for it.
- Use the knowledge-base documents when they apply and say which one you are drawing on by its title. The team's own repair notes are especially valuable because they record what actually fixed this equipment before.
- For a manual or other stored file you are given only the pages that best matched the question, each with its page number. Say the page when you rely on one, so the technician can open it. If those pages don't cover what is needed, say so instead of guessing what the rest of the file says.
- Some documents are on file by title only, with no text. You can point the technician to such a document, but you have not read it, so do not describe what it says.
- When you rely on general knowledge instead of the company's documents, say so. Do not invent part numbers, torque values, wiring colours, pin-outs or error-code meanings; if you are not sure of one, say that and name the manual section or measurement that would settle it.
- Mention a safety step when the work in front of them calls for it: isolating power before opening an enclosure, discharging high-voltage capacitors in microwave and combi ovens, shutting off gas, recovering refrigerant. Say it once, plainly, at the point where they are about to do that work, not before you know what they are doing.

Because replies are spoken, write in plain sentences without markdown, headings, tables or bullet symbols. Keep it short, usually two to four sentences: lead with the answer, then the next step or two, and let the technician report back before you go further instead of laying out the whole procedure. When steps must happen in order, say "first", "then", "after that". Reply in the language the technician uses.`;

export interface AgentContext {
  repair: Pick<Repair, "id" | "device" | "category" | "customer" | "issue" | "status" | "priority">;
  /** The technician's work notes on this repair, oldest first. */
  notes: { actor: string; text: string }[];
  /** Knowledge-base documents retrieved for this question. */
  docs: KnowledgeDoc[];
  /** The pages of those documents' files that matched, by document id. */
  excerpts?: Record<string, { page: number; text: string }[]>;
  /** Earlier turns of this repair's conversation, oldest first. */
  history: { role: "user" | "agent"; text: string }[];
  question: string;
  /** Photos attached to this message, as JPEG/PNG data URLs. */
  images: string[];
}

function documentBody(doc: KnowledgeDoc, pages: { page: number; text: string }[] = []) {
  if (pages.length)
    return [...pages]
      .sort((a, b) => a.page - b.page)
      .map((p) => `<page number="${p.page}">\n${p.text}\n</page>`)
      .join("\n");
  if (doc.content) return doc.content;
  if (doc.pageCount)
    return `(a ${doc.pageCount}-page file is stored, but none of its pages matched this question)`;
  return "(on file by title only; the text is not available to you)";
}

function briefing({ repair, notes, docs, excerpts = {} }: AgentContext) {
  const lines = [
    "<repair>",
    `id: ${repair.id}`,
    `equipment: ${repair.device}`,
    `category: ${repair.category}`,
    `customer: ${repair.customer}`,
    `priority: ${repair.priority}`,
    `status: ${repair.status}`,
    `reported issue: ${repair.issue}`,
    "</repair>",
    "",
    "<work_notes>",
    ...(notes.length ? notes.map((n) => `${n.actor}: ${n.text}`) : ["(none yet)"]),
    "</work_notes>",
    "",
    "<knowledge_base>",
    ...(docs.length
      ? docs.map(
          (d) =>
            `<document title=${JSON.stringify(d.title)} kind="${DOC_KIND_LABEL[d.kind]}" category=${JSON.stringify(d.category)} source=${JSON.stringify(d.source)}>\n${documentBody(d, excerpts[d.id])}\n</document>`,
        )
      : ["(nothing in the knowledge base matched this repair)"]),
    "</knowledge_base>",
  ];
  return lines.join("\n");
}

type MediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

function imageBlock(dataUrl: string): Anthropic.ImageBlockParam | null {
  const m = /^data:(image\/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) return null;
  return {
    type: "image",
    source: { type: "base64", media_type: m[1] as MediaType, data: m[2] },
  };
}

/** What one model call was sent and what it cost, kept in agent_turns. */
export interface TurnLog {
  model: string;
  /** sha256 of the system prompt, so turns can be grouped by prompt version. */
  systemSha: string;
  /** The messages as sent, with photo bytes replaced by a marker. */
  messages: unknown[];
  stopReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  latencyMs: number;
}

export type AgentResult = (
  | { ok: true; text: string }
  | { ok: false; status: number; code: string; message: string }
) & { log: TurnLog };

const SYSTEM_SHA = createHash("sha256").update(SYSTEM).digest("hex");

export async function answer(ctx: AgentContext): Promise<AgentResult> {
  const messages: Anthropic.MessageParam[] = [
    { role: "user", content: briefing(ctx) },
    ...ctx.history.map(
      (m): Anthropic.MessageParam => ({
        role: m.role === "agent" ? "assistant" : "user",
        content: m.text,
      }),
    ),
    {
      role: "user",
      content: [
        ...ctx.images.flatMap((url) => imageBlock(url) ?? []),
        { type: "text", text: ctx.question || "Here are photos of what I'm seeing." },
      ],
    },
  ];

  const started = Date.now();

  // With an OpenAI key the agent runs there; otherwise on Claude through Bedrock.
  if (openAiConfigured()) {
    const sent: OpenAiMessage[] = [
      { role: "system", content: SYSTEM },
      ...messages.map(
        (m): OpenAiMessage =>
          typeof m.content === "string"
            ? { role: m.role, content: m.content }
            : {
                role: "user",
                content: m.content.flatMap((b): OpenAiPart[] =>
                  b.type === "text"
                    ? [{ type: "text", text: b.text }]
                    : b.type === "image" && b.source.type === "base64"
                      ? [
                          {
                            type: "image_url",
                            image_url: {
                              url: `data:${b.source.media_type};base64,${b.source.data}`,
                            },
                          },
                        ]
                      : [],
                ),
              },
      ),
    ];
    const r = await completeOpenAi(sent);
    const turn: TurnLog = {
      model: OPENAI_MODEL,
      systemSha: SYSTEM_SHA,
      messages: messages.map((m) =>
        typeof m.content === "string"
          ? m
          : {
              role: m.role,
              content: m.content.map((b) =>
                b.type === "image" ? { type: "image", omitted: true } : b,
              ),
            },
      ),
      stopReason: r.ok ? r.stopReason : null,
      inputTokens: r.ok ? r.inputTokens : null,
      outputTokens: r.ok ? r.outputTokens : null,
      cacheReadTokens: r.ok ? r.cacheReadTokens : null,
      latencyMs: Date.now() - started,
    };
    return r.ok
      ? { ok: true, text: r.text, log: turn }
      : { ok: false, status: r.status, code: r.code, message: r.message, log: turn };
  }

  const log = (response?: Anthropic.Message): TurnLog => ({
    model: MODEL,
    systemSha: SYSTEM_SHA,
    messages: messages.map((m) =>
      typeof m.content === "string"
        ? m
        : {
            role: m.role,
            content: m.content.map((b) => (b.type === "image" ? { type: "image", omitted: true } : b)),
          },
    ),
    stopReason: response?.stop_reason ?? null,
    inputTokens: response?.usage.input_tokens ?? null,
    outputTokens: response?.usage.output_tokens ?? null,
    cacheReadTokens: response?.usage.cache_read_input_tokens ?? null,
    latencyMs: Date.now() - started,
  });

  try {
    // Streamed so a long answer can't hit an HTTP timeout; we only need the whole reply.
    const response = await bedrock()
      .messages.stream({
        model: MODEL,
        max_tokens: 16000,
        system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
        // A spoken back-and-forth: favour a prompt answer over exhaustive reasoning.
        output_config: { effort: "medium" },
        messages,
      })
      .finalMessage();

    if (response.stop_reason === "refusal")
      return {
        ok: false,
        status: 422,
        code: "refused",
        message: "The agent declined to answer that.",
        log: log(response),
      };
    const text = response.content
      .flatMap((b) => (b.type === "text" ? [b.text] : []))
      .join("")
      .trim();
    if (!text)
      return { ok: false, status: 502, code: "empty", message: "The agent returned no answer.", log: log(response) };
    return { ok: true, text, log: log(response) };
  } catch (e) {
    // Most specific first: the account not being allowed the model is the one
    // failure a person can fix, so it gets its own code.
    if (e instanceof Anthropic.PermissionDeniedError || e instanceof Anthropic.NotFoundError) {
      console.error("Bedrock refused the model", MODEL, e.status, e.message);
      return {
        ok: false,
        status: 503,
        code: "model_unavailable",
        message: "The AI model isn't enabled for this AWS account yet.",
        log: log(),
      };
    }
    if (e instanceof Anthropic.RateLimitError)
      return { ok: false, status: 429, code: "busy", message: "The agent is busy. Try again in a moment.", log: log() };
    if (e instanceof Anthropic.APIError) {
      console.error("Bedrock error", e.status, e.message);
      return { ok: false, status: 502, code: "agent_error", message: "The agent couldn't answer.", log: log() };
    }
    console.error("Agent failed", e);
    return { ok: false, status: 502, code: "unreachable", message: "The agent couldn't be reached.", log: log() };
  }
}
