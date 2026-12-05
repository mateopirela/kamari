import { badRequest, fail, percia, validId } from "@/lib/percia";
import { refuse } from "@/lib/percia-auth";

/**
 * Start watching a camera or an uploaded video for a plain-language goal.
 *
 * Percia reads the goal first. When it is unclear it creates nothing and
 * answers 422 with a question: that comes back here as `clarify`, and the
 * watch is then created from the answered draft (`draftId`).
 */
export async function POST(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  const { cameraId, uploadId, goal, draftId } = (await request
    .json()
    .catch(() => ({}))) as {
    cameraId?: unknown;
    uploadId?: unknown;
    goal?: unknown;
    draftId?: unknown;
  };
  // A live camera, or an uploaded video file (played once, then the watch ends).
  const id = cameraId ?? uploadId;
  if (typeof id !== "string" || !validId(id))
    return badRequest("Invalid camera or file id.");

  const source = {
    sourceUrl: `${cameraId ? "percia-cam" : "percia-file"}://${id}`,
    destinations: [],
  };
  let body: Record<string, unknown>;
  if (typeof draftId === "string" && validId(draftId)) {
    body = { ...source, draftId };
  } else {
    const text = typeof goal === "string" ? goal.trim() : "";
    if (text.length < 5 || text.length > 500)
      return badRequest("Describe what to look for in 5 to 500 characters.");
    body = { ...source, goal: text };
  }

  const r = await percia("/watches/owned", { method: "POST", body });
  if (r.status === 201) return Response.json({ id: r.body.id });
  if (r.status === 422 && typeof r.body.draftId === "string")
    return Response.json({
      clarify: {
        draftId: r.body.draftId,
        question: r.body.question ?? "Can you be more specific?",
        options: r.body.options ?? [],
      },
    });
  return fail(r);
}
