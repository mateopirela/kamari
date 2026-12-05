import { createClient } from "@aws-amplifygen3/backend-client-js";

const deny = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status });

/**
 * Only signed-in members of the workspace may use Percia: every call spends
 * the company's Percia minutes. The browser sends its session token; the
 * database's own `whoami` says whether that user has a role here.
 *
 * Returns the response to send back when the caller is refused, else null.
 * Without a backend (plain local development) there is no sign-in to check.
 */
export async function refuse(request: Request): Promise<Response | null> {
  const url = process.env.AMPLIFY_BACKEND_URL;
  const key = process.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY;
  if (!url || !key)
    return process.env.NODE_ENV === "production"
      ? deny(503, "not_configured", "Sign-in is not set up on this server.")
      : null;

  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return deny(401, "unauthenticated", "Sign in to use the camera.");

  try {
    const who = await createClient(url, key, {
      webTokenProvider: async () => token,
    }).rpc("whoami");
    const role = (who.data as { role?: string | null } | null)?.role;
    if (who.error || !role)
      return deny(403, "forbidden", "Your account can't use the camera.");
    return null;
  } catch {
    return deny(503, "unreachable", "Sign-in could not be checked.");
  }
}
