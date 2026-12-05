/**
 * The official Percia SDK client (@percia/sdk), for server code only: it holds
 * the API key. New Percia calls go through this; src/lib/percia.ts is the older
 * hand-written client the earlier routes still use.
 */
import { createClient, type PerciaClient } from "@percia/sdk";

let client: PerciaClient | undefined;

export const perciaConfigured = () => Boolean(process.env.PERCIA_API_KEY);

export function perciaSdk() {
  return (client ??= createClient({
    apiKey: process.env.PERCIA_API_KEY,
    ...(process.env.PERCIA_API_URL
      ? { baseUrl: process.env.PERCIA_API_URL.replace(/\/api\/?$/, "") }
      : {}),
    appInfo: "kamari",
  }));
}

/** Percia's own error text and status, from an SDK result that failed. */
export function sdkFailure(error: unknown, response: Response | undefined) {
  const e = (error ?? {}) as { error?: { code?: string; message?: string }; message?: string };
  return Response.json(
    {
      error: {
        code: e.error?.code ?? "error",
        message: e.error?.message ?? e.message ?? "Percia couldn't do that.",
      },
    },
    { status: response?.status && response.status >= 400 ? response.status : 502 },
  );
}

/**
 * Send one part of a video file to Percia. The SDK's generated operation takes
 * no body, so this one call is made directly with the same key and host.
 */
export async function sendPart(uploadId: string, part: number, bytes: Uint8Array) {
  const res = await fetch(`${perciaSdk().baseUrl}/uploads/${uploadId}/parts/${part}`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${process.env.PERCIA_API_KEY}`,
      "content-type": "application/octet-stream",
    },
    body: bytes as BodyInit,
    signal: AbortSignal.timeout(45_000),
    cache: "no-store",
  });
  const body = (await res.json().catch(() => ({}))) as {
    etag?: string;
    error?: { code?: string; message?: string };
  };
  return { status: res.status, etag: body.etag, error: body.error };
}
