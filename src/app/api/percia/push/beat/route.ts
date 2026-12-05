import { badRequest, perciaCam, validCameraToken } from "@/lib/percia";
import { refuse } from "@/lib/percia-auth";

/**
 * Tells Percia a push camera is still sending (every 20 seconds), or that it
 * has stopped. Body: `{ token, stopped? }`.
 */
export async function POST(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  const { token, stopped } = (await request.json().catch(() => ({}))) as {
    token?: unknown;
    stopped?: unknown;
  };
  if (!validCameraToken(token)) return badRequest("Invalid camera token.");
  const r = await perciaCam(stopped === true ? "/cam/stopped" : "/cam/heartbeat", token, "POST");
  return Response.json({ ok: r.status === 204 || r.status === 200 });
}
