import { badRequest, validId } from "@/lib/percia";
import { refuse } from "@/lib/percia-auth";
import { PIECE_BYTES, putPiece, videoStagingConfigured } from "@/lib/video-staging";

/** Receives one piece of a video part: `PUT ?part=<n>&piece=<m>`, bytes as the body. */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const refused = await refuse(request);
  if (refused) return refused;
  const { id } = await params;
  if (!validId(id)) return badRequest("Invalid file id.");
  if (!videoStagingConfigured()) return badRequest("File storage is not set up on this server.");

  const query = new URL(request.url).searchParams;
  const part = Number(query.get("part"));
  const piece = Number(query.get("piece"));
  const whole = (n: number, max: number) => Number.isInteger(n) && n >= 1 && n <= max;
  if (!whole(part, 10000) || !whole(piece, 64))
    return badRequest("A part and a piece number are required.");

  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength === 0) return badRequest("That piece is empty.");
  if (body.byteLength > PIECE_BYTES)
    return Response.json(
      { error: { code: "too_large", message: "That piece is too large." } },
      { status: 413 },
    );

  try {
    await putPiece(id, part, piece, body);
  } catch (e) {
    console.error("Video piece upload failed", e);
    return Response.json(
      { error: { code: "storage_failed", message: "The video couldn't be stored." } },
      { status: 502 },
    );
  }
  return Response.json({ ok: true });
}
