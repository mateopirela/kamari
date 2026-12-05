import { badRequest, fail, percia, validId } from "@/lib/percia";
import { refuse } from "@/lib/percia-auth";

/** A WHEP address and a 10 minute viewer token for this one camera. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const refused = await refuse(request);
  if (refused) return refused;
  const { id } = await params;
  if (!validId(id)) return badRequest("Invalid camera id.");
  const r = await percia(`/cameras/${id}/live`, { method: "POST" });
  if (r.status !== 200) return fail(r);
  return Response.json({ whepUrl: r.body.whepUrl, token: r.body.token });
}
