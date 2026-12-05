import { transcribe, voiceConfigured, voiceError } from "@/lib/elevenlabs";
import { refuse } from "@/lib/percia-auth";

const MAX_BYTES = 4 * 1024 * 1024;

/** Turns one spoken message into text. The request body is the recording. */
export async function POST(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  if (!voiceConfigured())
    return voiceError(503, "not_configured", "ELEVENLABS_API_KEY is not set on the server.");

  const audio = await request.blob().catch(() => null);
  if (!audio || audio.size === 0)
    return voiceError(400, "invalid_request", "A recording is required.");
  if (audio.size > MAX_BYTES)
    return voiceError(413, "too_large", "That recording is too long.");
  return transcribe(audio);
}
