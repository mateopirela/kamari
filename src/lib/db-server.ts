import { createClient } from "@aws-amplifygen3/backend-client-js";

/**
 * A database client that acts as the signed-in caller of a route, so row level
 * security applies. Call only after `refuse(request)` has let the request in.
 */
export function callerDb(request: Request) {
  const token = request.headers.get("authorization")!.replace(/^Bearer\s+/i, "");
  return createClient(
    process.env.AMPLIFY_BACKEND_URL!,
    process.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY!,
    { webTokenProvider: async () => token, db: { timeout: 10000, retry: false } },
  );
}

export const apiError = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status });
