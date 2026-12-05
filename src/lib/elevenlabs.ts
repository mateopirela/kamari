/**
 * Server-side client for ElevenLabs speech (https://elevenlabs.io/docs/api-reference).
 * Only import this from route handlers: it reads the API key.
 *
 *   ELEVENLABS_API_KEY    required
 *   ELEVENLABS_VOICE_ID   optional; defaults to the account's first voice
 *   ELEVENLABS_TTS_MODEL  optional; defaults to eleven_flash_v2_5 (low latency)
 *   ELEVENLABS_STT_MODEL  optional; defaults to scribe_v2
 */
const BASE = "https://api.elevenlabs.io/v1";

const key = () => process.env.ELEVENLABS_API_KEY;
export const voiceConfigured = () => Boolean(key());

export const voiceError = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status });

let firstVoice: Promise<string | null> | undefined;

/** The voice replies are read in: the configured one, else the account's first. */
async function voiceId(): Promise<string | null> {
  if (process.env.ELEVENLABS_VOICE_ID) return process.env.ELEVENLABS_VOICE_ID;
  firstVoice ??= fetch(`${BASE}/voices`, {
    headers: { "xi-api-key": key()! },
    cache: "no-store",
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((d: { voices?: { voice_id: string }[] } | null) => d?.voices?.[0]?.voice_id ?? null)
    .catch(() => null);
  const id = await firstVoice;
  if (!id) firstVoice = undefined; // Don't cache a failed lookup.
  return id;
}

/** Text to speech. Returns MP3 audio, or an error response. */
export async function synthesize(text: string): Promise<Response> {
  const voice = await voiceId();
  if (!voice) return voiceError(502, "no_voice", "No ElevenLabs voice is available.");
  try {
    const res = await fetch(
      `${BASE}/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`,
      {
        method: "POST",
        headers: { "xi-api-key": key()!, "content-type": "application/json" },
        body: JSON.stringify({
          text,
          model_id: process.env.ELEVENLABS_TTS_MODEL ?? "eleven_flash_v2_5",
        }),
        cache: "no-store",
      },
    );
    if (!res.ok) {
      console.error("ElevenLabs text-to-speech failed", res.status);
      return voiceError(502, "speech_failed", "The voice service refused the request.");
    }
    return new Response(res.body, {
      headers: { "content-type": "audio/mpeg", "cache-control": "private, no-store" },
    });
  } catch {
    return voiceError(502, "unreachable", "The voice service could not be reached.");
  }
}

/** Speech to text for one recording. */
export async function transcribe(audio: Blob): Promise<Response> {
  const form = new FormData();
  form.append("model_id", process.env.ELEVENLABS_STT_MODEL ?? "scribe_v2");
  form.append("file", audio, "speech");
  try {
    const res = await fetch(`${BASE}/speech-to-text`, {
      method: "POST",
      headers: { "xi-api-key": key()! },
      body: form,
      cache: "no-store",
    });
    if (!res.ok) {
      console.error("ElevenLabs speech-to-text failed", res.status);
      return voiceError(502, "transcription_failed", "The voice service refused the recording.");
    }
    const data = (await res.json()) as { text?: string };
    return Response.json({ text: (data.text ?? "").trim() });
  } catch {
    return voiceError(502, "unreachable", "The voice service could not be reached.");
  }
}
