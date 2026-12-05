import { fail, percia } from "@/lib/percia";
import { refuse } from "@/lib/percia-auth";

/**
 * A short-lived Percia page where the technician picks a video file. The file
 * goes from their browser straight to Percia, so its size never meets this
 * server's request limit.
 */
export async function POST(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;
  const r = await percia("/uploads/link", { method: "POST" });
  if (r.status !== 201) return fail(r);
  return Response.json({
    uploadUrl: r.body.uploadUrl,
    createdAt: r.body.createdAt,
    expiresAt: r.body.expiresAt,
    maxMb: r.body.maxMb ?? null,
    maxSeconds: r.body.maxSeconds ?? null,
  });
}
