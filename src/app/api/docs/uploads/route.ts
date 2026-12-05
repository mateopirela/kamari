import { apiError } from "@/lib/db-server";
import { docStorageConfigured, MAX_PARTS, PART_BYTES, putPart, UPLOAD_ID } from "@/lib/docs-server";
import { refuse } from "@/lib/percia-auth";

/**
 * Receives one piece of a knowledge-base file: `PUT ?upload=<uuid>&part=<n>`
 * with the bytes as the body. The browser picks the upload id, sends the
 * pieces in order from 1, then calls POST /api/docs to finish.
 */
export async function PUT(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  if (!docStorageConfigured())
    return apiError(503, "not_configured", "File storage is not set up on this server.");

  const query = new URL(request.url).searchParams;
  const upload = query.get("upload") ?? "";
  const part = Number(query.get("part"));
  if (!UPLOAD_ID.test(upload) || !Number.isInteger(part) || part < 1 || part > MAX_PARTS)
    return apiError(400, "invalid_request", "An upload and a part number are required.");

  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength === 0) return apiError(400, "invalid_request", "That piece is empty.");
  if (body.byteLength > PART_BYTES) return apiError(413, "too_large", "That piece is too large.");

  try {
    await putPart(upload, part, body);
  } catch (e) {
    console.error("Document piece upload failed", e);
    return apiError(502, "storage_failed", "The file couldn't be stored.");
  }
  return Response.json({ ok: true });
}
