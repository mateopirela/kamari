/**
 * The repair agent on OpenAI. Used instead of Claude on Bedrock whenever
 * OPENAI_API_KEY is set (see agent-server.ts). Only import this from server code.
 *
 *   OPENAI_API_KEY  required to use this path.
 *   OPENAI_MODEL    optional; defaults to the model the manual finder uses.
 */
export const OPENAI_MODEL = process.env.OPENAI_MODEL ?? "gpt-5-mini";

export const openAiConfigured = () => Boolean(process.env.OPENAI_API_KEY);

export type OpenAiPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface OpenAiMessage {
  role: "system" | "user" | "assistant";
  content: string | OpenAiPart[];
}

export type OpenAiResult =
  | {
      ok: true;
      text: string;
      stopReason: string | null;
      inputTokens: number | null;
      outputTokens: number | null;
      cacheReadTokens: number | null;
    }
  | { ok: false; status: number; code: string; message: string };

interface Completion {
  choices?: {
    finish_reason?: string;
    message?: { content?: string | null; refusal?: string | null };
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
  error?: { message?: string; code?: string; param?: string };
}

async function call(messages: OpenAiMessage[], effort: boolean) {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      messages,
      // Counts the model's reasoning too, so leave room beyond a short spoken answer.
      max_completion_tokens: 4000,
      // A spoken back-and-forth: favour a prompt answer over exhaustive reasoning.
      ...(effort ? { reasoning_effort: "low" } : {}),
    }),
    // Hosting cuts a request off at 60 seconds; fail on our own terms first.
    signal: AbortSignal.timeout(50_000),
    cache: "no-store",
  });
  const body = (await res.json().catch(() => ({}))) as Completion;
  return { status: res.status, body };
}

/** One chat completion. Never throws. */
export async function completeOpenAi(messages: OpenAiMessage[]): Promise<OpenAiResult> {
  try {
    let r = await call(messages, true);
    // A model that takes no reasoning setting says so by name: ask again without it.
    if (r.status === 400 && r.body.error?.param === "reasoning_effort")
      r = await call(messages, false);

    if (r.status === 401 || r.status === 403 || r.status === 404) {
      console.error("OpenAI refused the model", OPENAI_MODEL, r.status, r.body.error?.message);
      return {
        ok: false,
        status: 503,
        code: "model_unavailable",
        message: "The AI model isn't available with this OpenAI key.",
      };
    }
    if (r.status === 429)
      return { ok: false, status: 429, code: "busy", message: "The agent is busy. Try again in a moment." };
    if (r.status !== 200) {
      console.error("OpenAI error", r.status, r.body.error?.message);
      return { ok: false, status: 502, code: "agent_error", message: "The agent couldn't answer." };
    }

    const choice = r.body.choices?.[0];
    if (choice?.message?.refusal)
      return { ok: false, status: 422, code: "refused", message: "The agent declined to answer that." };
    const text = (choice?.message?.content ?? "").trim();
    if (!text) {
      console.error("OpenAI returned no text", choice?.finish_reason);
      return { ok: false, status: 502, code: "empty", message: "The agent returned no answer." };
    }
    return {
      ok: true,
      text,
      stopReason: choice?.finish_reason ?? null,
      inputTokens: r.body.usage?.prompt_tokens ?? null,
      outputTokens: r.body.usage?.completion_tokens ?? null,
      cacheReadTokens: r.body.usage?.prompt_tokens_details?.cached_tokens ?? null,
    };
  } catch (e) {
    console.error("OpenAI call failed", e);
    return { ok: false, status: 502, code: "unreachable", message: "The agent couldn't be reached." };
  }
}
