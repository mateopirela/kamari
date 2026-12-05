import { badRequest, fail, percia } from "@/lib/percia";
import { refuse } from "@/lib/percia-auth";

interface PerciaFile {
  id: string;
  name: string;
  status: "uploading" | "ready" | "failed";
  error: string | null;
  durationSeconds: number | null;
  createdAt: string;
}

/** The newest video file uploaded after `after` (when its upload page was made). */
export async function GET(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  const after = Date.parse(new URL(request.url).searchParams.get("after") ?? "");
  if (Number.isNaN(after)) return badRequest("`after` must be a date.");

  const r = await percia("/uploads");
  if (r.status !== 200) return fail(r);
  // Newest first.
  const files = (Array.isArray(r.body) ? r.body : []) as PerciaFile[];
  const file = files.find((f) => Date.parse(f.createdAt) >= after);
  return Response.json({
    file: file
      ? {
          id: file.id,
          name: file.name,
          status: file.status,
          error: file.error,
          durationSeconds: file.durationSeconds,
        }
      : null,
  });
}
