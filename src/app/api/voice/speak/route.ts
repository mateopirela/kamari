import { synthesize, voiceConfigured, voiceError } from "@/lib/elevenlabs";
import { refuse } from "@/lib/percia-auth";

const MAX_CHARS = 2500;

/** Reads a reply aloud. Members only: every call spends ElevenLabs credits. */
export async function POST(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  if (!voiceConfigured())
    return voiceError(503, "not_configured", "ELEVENLABS_API_KEY is not set on the server.");

  const { text } = (await request.json().catch(() => ({}))) as { text?: unknown };
  if (typeof text !== "string" || !text.trim())
    return voiceError(400, "invalid_request", "Text is required.");
  return synthesize(text.trim().slice(0, MAX_CHARS));
}
