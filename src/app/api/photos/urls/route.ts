import { apiError, callerDb } from "@/lib/db-server";
import { refuse } from "@/lib/percia-auth";
import { photoStorageConfigured, photoUrl, URL_TTL_SECONDS } from "@/lib/photos-server";

/**
 * Short-lived display links for photos. The body is `{ ids: string[] }`; only
 * photos the caller may read (row level security) get a link.
 */
export async function POST(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  if (!photoStorageConfigured())
    return apiError(503, "not_configured", "Photo storage is not set up on this server.");

  const { ids } = (await request.json().catch(() => ({}))) as { ids?: unknown };
  const wanted = Array.isArray(ids)
    ? ids.filter((x): x is string => typeof x === "string" && /^[0-9a-f-]{36}$/.test(x)).slice(0, 500)
    : [];
  if (wanted.length === 0) return Response.json({ urls: {}, expiresIn: URL_TTL_SECONDS });

  const rows = await callerDb(request)
    .from("repair_photos")
    .select("id, s3_key")
    .in("id", wanted)
    .not("s3_key", "is", null);
  if (rows.error) return apiError(502, "data_unavailable", "The photos couldn't be loaded.");

  const urls: Record<string, string> = {};
  await Promise.all(
    (rows.data as { id: string; s3_key: string }[]).map(async (r) => {
      urls[r.id] = await photoUrl(r.s3_key);
    }),
  );
  return Response.json({ urls, expiresIn: URL_TTL_SECONDS });
}
