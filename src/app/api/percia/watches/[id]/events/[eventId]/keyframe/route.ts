import { badRequest, perciaFile, validId } from "@/lib/percia";
import { refuse } from "@/lib/percia-auth";

/** The picture (JPEG) taken at the moment of a detection. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; eventId: string }> },
) {
  const refused = await refuse(request);
  if (refused) return refused;
  const { id, eventId } = await params;
  if (!validId(id) || !validId(eventId)) return badRequest("Invalid id.");
  return perciaFile(`/watches/${id}/events/${eventId}/keyframe`);
}
