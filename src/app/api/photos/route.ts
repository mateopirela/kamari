import { apiError, callerDb } from "@/lib/db-server";
import { refuse } from "@/lib/percia-auth";
import { deletePhoto, parseImage, photoStorageConfigured, putPhoto } from "@/lib/photos-server";

const MAX_BYTES = 4 * 1024 * 1024;

/** Stores one photo for a repair. The body is `{ repairId, dataUrl }`. */
export async function POST(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  if (!photoStorageConfigured())
    return apiError(503, "not_configured", "Photo storage is not set up on this server.");

  const { repairId, dataUrl } = (await request.json().catch(() => ({}))) as {
    repairId?: unknown;
    dataUrl?: unknown;
  };
  if (typeof repairId !== "string" || !/^[A-Za-z0-9-]{1,40}$/.test(repairId))
    return apiError(400, "invalid_request", "A repair is required.");
  const image = typeof dataUrl === "string" ? parseImage(dataUrl) : null;
  if (!image) return apiError(400, "invalid_request", "That isn't a photo this app can store.");
  if (image.body.byteLength > MAX_BYTES) return apiError(413, "too_large", "That photo is too large.");

  const key = `repairs/${repairId}/${crypto.randomUUID()}.${image.extension}`;
  try {
    await putPhoto(key, image.body, image.contentType);
  } catch (e) {
    console.error("Photo upload failed", e);
    return apiError(502, "storage_failed", "The photo couldn't be stored.");
  }

  // Inserted as the caller: only the owner or the assigned technician may add.
  const row = await callerDb(request)
    .from("repair_photos")
    .insert({ repair_id: repairId, s3_key: key })
    .select("id");
  const id = (row.data as { id: string }[] | null)?.[0]?.id;
  if (row.error || !id) {
    await deletePhoto(key).catch(() => {});
    return apiError(403, "forbidden", "You can't add photos to this repair.");
  }
  return Response.json({ id });
}

/** Removes a photo (`?id=`). Row level security lets only the owner do it. */
export async function DELETE(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!/^[0-9a-f-]{36}$/.test(id)) return apiError(400, "invalid_request", "A photo id is required.");

  const gone = await callerDb(request).from("repair_photos").delete().eq("id", id).select("s3_key");
  if (gone.error) return apiError(502, "data_unavailable", "The photo couldn't be removed.");
  const row = (gone.data as { s3_key: string | null }[])[0];
  if (!row) return apiError(403, "forbidden", "Only the owner can remove photos.");
  if (row.s3_key && photoStorageConfigured())
    await deletePhoto(row.s3_key).catch((e) => console.error("Photo object left behind", row.s3_key, e));
  return Response.json({ ok: true });
}
