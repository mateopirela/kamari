/** Server routes only; imports use the same writer with their existing client. */
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { indexDocument, hybridEnabled, hash, verifiedManual } from "./manual-index.ts";
import { voyageConfigured } from "./voyage.ts";

export async function indexUploadedManual(
  id: string, title: string, filename: string, bytes: Uint8Array, pages: string[],
): Promise<string> {
  if (!hybridEnabled() || !voyageConfigured()) return "disabled";
  try {
    const db = createClient(process.env.AMPLIFY_BACKEND_URL!, {
      awsCredentialsProvider: fromNodeProviderChain(), db: { timeout: 15000, retry: false },
    });
    return (await indexDocument(db, {
      id, title, pages, documentHash: hash(bytes), verified: verifiedManual(bytes, filename),
    })).status;
  } catch {
    console.warn("Manual indexing deferred; saved pages remain available for backfill");
    return "pending";
  }
}
