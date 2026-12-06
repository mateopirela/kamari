import { CATEGORIES, DOC_KIND_LABEL } from "@/lib/data";
import { apiError, callerDb } from "@/lib/db-server";
import { pageRows, readDocText } from "@/lib/doc-text";
import {
  assemble,
  deleteDocFile,
  deleteParts,
  docKey,
  docStorageConfigured,
  safeFileName,
  UPLOAD_ID,
} from "@/lib/docs-server";
import { refuse } from "@/lib/percia-auth";
import { indexUploadedManual } from "@/lib/manual-index-server";

const ROWS_PER_INSERT = 50;

/**
 * Finishes an upload: joins its pieces into the file, reads the text out of
 * it and adds the document with one row per page. The body is
 * `{ upload, fileName, contentType, title, kind, category }`.
 */
export async function POST(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  if (!docStorageConfigured())
    return apiError(503, "not_configured", "File storage is not set up on this server.");

  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const upload = text(body.upload, 40);
  const fileName = safeFileName(text(body.fileName, 200));
  const contentType = text(body.contentType, 100) || "application/octet-stream";
  const title = text(body.title, 200);
  const kind = text(body.kind, 20);
  const category = text(body.category, 60);
  if (!UPLOAD_ID.test(upload) || !title || !(kind in DOC_KIND_LABEL) || !CATEGORIES.includes(category))
    return apiError(400, "invalid_request", "A file, a title, a type and a category are required.");

  const key = docKey(upload, fileName);
  let bytes: Uint8Array | null;
  try {
    bytes = await assemble(upload, key, contentType);
    await deleteParts(upload);
  } catch (e) {
    console.error("Document assembly failed", e);
    return apiError(502, "storage_failed", "The file couldn't be stored.");
  }
  if (!bytes) return apiError(400, "invalid_request", "The upload is incomplete or too large.");

  // A file we can't read is still kept: it is on file by title, and can be opened.
  let pages: string[] | null = null;
  try {
    pages = (await readDocText(bytes, fileName, contentType))?.pages ?? null;
  } catch (e) {
    console.error("Document text could not be read", fileName, e);
  }

  // Inserted as the caller, so row level security decides who may add.
  const db = callerDb(request);
  const added = await db
    .from("docs")
    .insert({ title, kind, category, s3_key: key, file_name: fileName, page_count: pages?.length ?? null })
    .select("id");
  const id = (added.data as { id: string }[] | null)?.[0]?.id;
  if (added.error || !id) {
    await deleteDocFile(key).catch(() => {});
    return apiError(403, "forbidden", "You can't add documents.");
  }

  const rows = pageRows(id, pages ?? []);
  for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
    const saved = await db.from("doc_pages").insert(rows.slice(i, i + ROWS_PER_INSERT));
    if (saved.error) {
      console.error("Document pages could not be saved", id, saved.error);
      return Response.json({ id, pages: pages?.length ?? 0, readable: i, partial: true });
    }
  }
  const indexing = pages?.length
    ? await indexUploadedManual(id, title, fileName, bytes, pages)
    : "empty";
  return Response.json({ id, pages: pages?.length ?? 0, readable: rows.length, indexing });
}

/** Removes a document and its file (`?id=`). Row level security lets only the owner do it. */
export async function DELETE(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!UPLOAD_ID.test(id)) return apiError(400, "invalid_request", "A document id is required.");

  const gone = await callerDb(request).from("docs").delete().eq("id", id).select("s3_key");
  if (gone.error) return apiError(502, "data_unavailable", "The document couldn't be removed.");
  const row = (gone.data as { s3_key: string | null }[])[0];
  if (!row) return apiError(403, "forbidden", "Only the owner can remove documents.");
  if (row.s3_key && docStorageConfigured())
    await deleteDocFile(row.s3_key).catch((e) => console.error("Document file left behind", row.s3_key, e));
  return Response.json({ ok: true });
}
