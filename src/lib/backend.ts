import { createClient } from "@aws-amplifygen3/backend-client-js";

const url = process.env.AMPLIFY_BACKEND_URL;
const key = process.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY;

export const backendConfigured = Boolean(url && key);

let client: ReturnType<typeof createClient> | undefined;

/** The app's one backend client (data and sign-in). Browser only. */
export function backend() {
  if (!client) client = createClient(url!, key!);
  return client;
}

/** Where sign-in links and OAuth redirects come back to. */
export const callbackURL = () => `${window.location.origin}/`;

/**
 * Emails a sign-in link to someone else (a technician being invited).
 * Uses its own throwaway client so it can never touch the sender's session.
 */
export async function sendSignInLink(email: string) {
  const mailer = createClient(url!, key!, {
    auth: { sessionStore: "memory", storageKey: "kamari-invite" },
  });
  const { error } = await mailer.auth.signIn.magicLink({
    email,
    callbackURL: callbackURL(),
  });
  return error;
}

/** The signed-in user's token, for the app's own member-only API routes. */
export async function authHeader(): Promise<Record<string, string>> {
  if (!backendConfigured) return {};
  const { data } = await backend().auth.getSession();
  const token = data?.session?.access_token;
  return token ? { authorization: `Bearer ${token}` } : {};
}
