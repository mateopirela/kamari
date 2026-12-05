import { badRequest, fail, percia, validId } from "@/lib/percia";
import { refuse } from "@/lib/percia-auth";

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const refused = await refuse(request);
  if (refused) return refused;
  const { id } = await params;
  if (!validId(id)) return badRequest("Invalid file id.");
  const r = await percia(`/uploads/${id}`, { method: "DELETE" });
  // Percia removes a file with its last watch, so "already gone" is fine.
  if (r.status !== 204 && r.status !== 200 && r.status !== 404) return fail(r);
  return Response.json({ ok: true });
}
