import { badRequest } from "@/lib/percia";
import { refuse } from "@/lib/percia-auth";
import { perciaConfigured, perciaSdk, sdkFailure } from "@/lib/percia-sdk";
import { PIECE_BYTES, videoStagingConfigured } from "@/lib/video-staging";

/**
 * Begin uploading a video from this app's own file picker. Percia says how
 * the file must be cut into parts; the browser then sends each part in pieces
 * (PUT .../pieces), has it passed on (POST .../relay) and finishes
 * (POST .../complete).
 */
export async function POST(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  if (!perciaConfigured())
    return Response.json(
      { error: { code: "not_configured", message: "PERCIA_API_KEY is not set on the server." } },
      { status: 503 },
    );
  // Without somewhere to hold the pieces, the tab falls back to Percia's own uploader.
  if (!videoStagingConfigured())
    return Response.json(
      { error: { code: "no_storage", message: "File storage is not set up on this server." } },
      { status: 503 },
    );

  const { name, size } = (await request.json().catch(() => ({}))) as {
    name?: unknown;
    size?: unknown;
  };
  if (typeof name !== "string" || !name.trim() || typeof size !== "number" || size < 1)
    return badRequest("A file name and size are required.");

  const { data, error, response } = await perciaSdk().api.startUpload({
    body: { name: name.trim().slice(0, 255), size },
  });
  if (error || !data?.id || !data.partSize || !data.parts) return sdkFailure(error, response);
  return Response.json({
    id: data.id,
    partSize: data.partSize,
    parts: data.parts,
    pieceSize: PIECE_BYTES,
  });
}
