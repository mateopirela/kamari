import { badRequest, fail, percia } from "@/lib/percia";
import { refuse } from "@/lib/percia-auth";

/**
 * Create a "push" camera: one this app publishes video to itself, from the
 * technician's own browser, instead of sending them to Percia's pairing page.
 * The token it returns can only publish video to this one camera.
 */
export async function POST(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  const { name } = (await request.json().catch(() => ({}))) as { name?: unknown };
  if (typeof name !== "string" || !name.trim())
    return badRequest("A camera name is required.");

  const r = await percia("/cameras", {
    method: "POST",
    body: { name: name.trim().slice(0, 60), kind: "push" },
  });
  if (r.status !== 201) return fail(r);
  const camera = r.body.camera as { id: string };
  return Response.json({ id: camera.id, token: r.body.token });
}
