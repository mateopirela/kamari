/**
 * Server-side client for the Percia API (https://percia.ai/docs).
 * Only import this from route handlers: it reads the API key.
 *
 * PERCIA_API_KEY needs the scopes cameras:read, cameras:write, watches:read,
 * watches:write, watches:delete and events:read.
 */
const BASE = (
  process.env.PERCIA_API_URL ?? "https://playground.percia.ai/api"
).replace(/\/$/, "");

export type Json = Record<string, unknown>;

const error = (status: number, code: string, message: string) => ({
  status,
  body: { error: { code, message } } as Json,
});

const NOT_CONFIGURED = error(
  503,
  "not_configured",
  "PERCIA_API_KEY is not set on the server.",
);
const UNREACHABLE = error(502, "unreachable", "Percia could not be reached.");

/** Percia ids are short URL-safe strings; anything else never reaches a path. */
export const validId = (id: string) => /^[A-Za-z0-9_-]{1,64}$/.test(id);

export const badRequest = (message: string) =>
  Response.json({ error: { code: "invalid_request", message } }, { status: 400 });

function request(path: string, method: string, body?: unknown) {
  const key = process.env.PERCIA_API_KEY;
  if (!key) return null;
  return fetch(`${BASE}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
}

/** Call a JSON route of the Percia API. Never throws. */
export async function percia(
  path: string,
  { method = "GET", body }: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: Json }> {
  try {
    const res = await request(path, method, body);
    if (!res) return NOT_CONFIGURED;
    // Lists come back as arrays and a delete can have no body at all.
    const data = (await res.json().catch(() => ({}))) as Json;
    return { status: res.status, body: data };
  } catch {
    return UNREACHABLE;
  }
}

/** Fetch a binary route (a keyframe) and hand it on unchanged. */
export async function perciaFile(path: string): Promise<Response> {
  try {
    const res = await request(path, "GET");
    if (!res) return Response.json(NOT_CONFIGURED.body, { status: 503 });
    if (!res.ok) return new Response(null, { status: res.status });
    return new Response(res.body, {
      headers: {
        "content-type": res.headers.get("content-type") ?? "image/jpeg",
        "cache-control": "private, no-store",
      },
    });
  } catch {
    return Response.json(UNREACHABLE.body, { status: 502 });
  }
}

/** Pass Percia's error envelope on with its status. */
export const fail = (r: { status: number; body: Json }) =>
  Response.json(
    {
      error: r.body.error ?? {
        code: "error",
        message: `Percia answered ${r.status}.`,
      },
    },
    { status: r.status },
  );

/** A push camera's publish-only token, as Percia issues it. */
export const validCameraToken = (t: unknown): t is string =>
  typeof t === "string" && /^pc_[A-Za-z0-9_-]{8,200}$/.test(t);

/**
 * Call one of Percia's camera-side routes (`/cam/...`), which authenticate
 * with the camera's own token instead of the API key. Never throws.
 */
export async function perciaCam(
  path: string,
  token: string,
  method = "GET",
): Promise<{ status: number; body: Json }> {
  try {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    const data = (await res.json().catch(() => ({}))) as Json;
    return { status: res.status, body: data };
  } catch {
    return UNREACHABLE;
  }
}
