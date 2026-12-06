import { badRequest, validId } from "@/lib/percia";
import { refuse } from "@/lib/percia-auth";
import { sendPart } from "@/lib/percia-sdk";
import { clearStaged, readPart } from "@/lib/video-staging";

/** Join the pieces of one part and pass the part on to Percia. Returns its etag. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const refused = await refuse(request);
  if (refused) return refused;
  const { id } = await params;
  if (!validId(id)) return badRequest("Invalid file id.");
  const { part } = (await request.json().catch(() => ({}))) as { part?: unknown };
  if (typeof part !== "number" || !Number.isInteger(part) || part < 1 || part > 10000)
    return badRequest("A part number is required.");

  try {
    const bytes = await readPart(id, part);
    if (!bytes) return badRequest("No pieces have arrived for that part.");
    const sent = await sendPart(id, part, bytes);
    if (sent.status !== 200 || !sent.etag) {
      console.error("Percia refused a video part", sent.status, sent.error?.message);
      return Response.json(
        {
          error: {
            code: sent.error?.code ?? "error",
            message: sent.error?.message ?? "Percia didn't accept that part of the video.",
          },
        },
        { status: sent.status >= 400 ? sent.status : 502 },
      );
    }
    // Percia has it now: the copy here is no longer needed.
    await clearStaged(id, part).catch((e) => console.error("Staged pieces left behind", id, part, e));
    return Response.json({ partNumber: part, etag: sent.etag });
  } catch (e) {
    console.error("Video part relay failed", e);
    return Response.json(
      { error: { code: "relay_failed", message: "The video couldn't be passed on to Percia." } },
      { status: 502 },
    );
  }
}
