import { badRequest, perciaCam, validCameraToken } from "@/lib/percia";
import { refuse } from "@/lib/percia-auth";

const error = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status });

/**
 * WebRTC handshake for a push camera. Percia's media servers don't accept
 * requests from other sites' pages, so the browser's offer goes through here;
 * the video itself then flows straight from the browser to Percia.
 *
 * Body: `{ token, sdp }` (the camera's token and the browser's SDP offer).
 */
export async function POST(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  const { token, sdp } = (await request.json().catch(() => ({}))) as {
    token?: unknown;
    sdp?: unknown;
  };
  if (!validCameraToken(token)) return badRequest("Invalid camera token.");
  if (typeof sdp !== "string" || !sdp.startsWith("v=0") || sdp.length > 60_000)
    return badRequest("Invalid offer.");

  // Asked for on every connect: Percia may move a camera to another relay.
  const where = await perciaCam("/cam/whip", token);
  if (where.status !== 200 || typeof where.body.whipUrl !== "string")
    return error(502, "no_relay", "Percia didn't say where to send the video.");
  let whip: URL;
  try {
    whip = new URL(where.body.whipUrl);
  } catch {
    return error(502, "no_relay", "Percia didn't say where to send the video.");
  }
  // Only ever forward the token to Percia's own hosts.
  if (whip.protocol !== "https:" || !/(^|\.)percia\.ai$/.test(whip.hostname))
    return error(502, "no_relay", "Percia returned an unexpected video address.");

  try {
    const res = await fetch(whip, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/sdp" },
      body: sdp,
      cache: "no-store",
    });
    if (res.status !== 201 && res.status !== 200) {
      console.error("Percia WHIP refused the offer", res.status);
      return error(
        502,
        res.status === 406 ? "format_refused" : "publish_failed",
        res.status === 406
          ? "Percia couldn't accept this phone's video format."
          : "Percia didn't accept the camera connection.",
      );
    }
    return Response.json({ sdp: await res.text() });
  } catch {
    return error(502, "unreachable", "Percia's video server could not be reached.");
  }
}
