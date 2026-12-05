import { badRequest, fail, percia } from "@/lib/percia";
import { refuse } from "@/lib/percia-auth";

/** Create a camera and return the single-use link that pairs a device to it. */
export async function POST(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  const { name } = (await request.json().catch(() => ({}))) as { name?: unknown };
  if (typeof name !== "string" || !name.trim())
    return badRequest("A camera name is required.");

  const r = await percia("/cameras", {
    method: "POST",
    body: { name: name.trim().slice(0, 60) },
  });
  if (r.status !== 201) return fail(r);
  const camera = r.body.camera as { id: string };
  return Response.json({
    id: camera.id,
    pairUrl: r.body.pairUrl,
    pairExpiresAt: r.body.pairExpiresAt,
  });
}
