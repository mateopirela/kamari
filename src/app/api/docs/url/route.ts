import { apiError, callerDb } from "@/lib/db-server";
import { DOC_URL_TTL_SECONDS, docStorageConfigured, docUrl } from "@/lib/docs-server";
import { refuse } from "@/lib/percia-auth";

/**
 * A short-lived link to open a document's file. The body is `{ id }`; row
 * level security decides whether the caller may read that document.
 */
export async function POST(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  if (!docStorageConfigured())
    return apiError(503, "not_configured", "File storage is not set up on this server.");

  const { id } = (await request.json().catch(() => ({}))) as { id?: unknown };
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id))
    return apiError(400, "invalid_request", "A document id is required.");

  const found = await callerDb(request).from("docs").select("s3_key, file_name").eq("id", id).maybeSingle();
  if (found.error) return apiError(502, "data_unavailable", "The document couldn't be loaded.");
  const row = found.data as { s3_key: string | null; file_name: string | null } | null;
  if (!row?.s3_key) return apiError(404, "not_found", "That document has no file.");

  return Response.json({
    url: await docUrl(row.s3_key, row.file_name ?? "document"),
    expiresIn: DOC_URL_TTL_SECONDS,
  });
}
