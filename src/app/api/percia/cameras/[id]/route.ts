import { badRequest, fail, percia, validId } from "@/lib/percia";
import { refuse } from "@/lib/percia-auth";

type Ctx = { params: Promise<{ id: string }> };

/** Is the paired device sending video yet? */
export async function GET(request: Request, { params }: Ctx) {
  const refused = await refuse(request);
  if (refused) return refused;
  const { id } = await params;
  if (!validId(id)) return badRequest("Invalid camera id.");
  const r = await percia(`/cameras/${id}/status`);
  if (r.status !== 200) return fail(r);
  return Response.json({ state: r.body.state, hint: r.body.hint ?? null });
}

export async function DELETE(request: Request, { params }: Ctx) {
  const refused = await refuse(request);
  if (refused) return refused;
  const { id } = await params;
  if (!validId(id)) return badRequest("Invalid camera id.");
  const r = await percia(`/cameras/${id}`, { method: "DELETE" });
  // Already gone is as good as removed.
  if (r.status !== 200 && r.status !== 404) return fail(r);
  return Response.json({ ok: true });
}
