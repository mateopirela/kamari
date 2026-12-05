import { voiceConfigured } from "@/lib/elevenlabs";
import { refuse } from "@/lib/percia-auth";

/** Tells a signed-in member whether ElevenLabs voice is set up on this server. */
export async function GET(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  return Response.json({ configured: voiceConfigured() });
}
