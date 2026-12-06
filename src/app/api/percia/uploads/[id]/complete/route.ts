import { badRequest, validId } from "@/lib/percia";
import { refuse } from "@/lib/percia-auth";
import { perciaSdk, sdkFailure } from "@/lib/percia-sdk";
import { clearStaged } from "@/lib/video-staging";

/** Finish the upload: Percia checks the file and, if it accepts it, it is ready to watch. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const refused = await refuse(request);
  if (refused) return refused;
  const { id } = await params;
  if (!validId(id)) return badRequest("Invalid file id.");
  const { parts } = (await request.json().catch(() => ({}))) as { parts?: unknown };
  const list = Array.isArray(parts)
    ? parts.filter(
        (p): p is { partNumber: number; etag: string } =>
          typeof p?.partNumber === "number" && typeof p?.etag === "string",
      )
    : [];
  if (!list.length) return badRequest("The parts are required.");

  const { data, error, response } = await perciaSdk().api.completeUpload({
    path: { id },
    body: { parts: list.map((p) => ({ partNumber: p.partNumber, etag: p.etag })) },
  });
  // Whatever happened, nothing staged for this upload is needed any more.
  await clearStaged(id).catch((e) => console.error("Staged pieces left behind", id, e));
  if (error || !data) return sdkFailure(error, response);
  if (data.status !== "ready")
    return Response.json(
      { error: { code: "refused", message: data.error ?? "Percia couldn't use that video." } },
      { status: 422 },
    );
  return Response.json({ id: data.id ?? id, name: data.name ?? "" });
}
