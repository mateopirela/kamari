/**
 * Dry-run by default. --execute explicitly authorizes embedding API charges.
 * Requires server-side AMPLIFY_BACKEND_URL + AWS credentials, and (for writes)
 * HYBRID_RETRIEVAL_ENABLED=1 + VOYAGE_API_KEY. Never prints credentials.
 */
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { readFileSync } from "node:fs";
import path from "node:path";
import { hash, hybridEnabled, indexDocument, verifiedManual } from "../src/lib/manual-index.ts";
import { readDocText } from "../src/lib/doc-text.ts";
import { voyageConfigured } from "../src/lib/voyage.ts";

const execute = process.argv.includes("--execute");
if (process.argv.slice(2).some((arg) => arg !== "--execute"))
  throw new Error("Usage: node --experimental-strip-types scripts/backfill-manual-index.mjs [--execute]");
if (!process.env.AMPLIFY_BACKEND_URL) throw new Error("Set AMPLIFY_BACKEND_URL");
if (execute && (!hybridEnabled() || !voyageConfigured()))
  throw new Error("Execution requires HYBRID_RETRIEVAL_ENABLED=1 and VOYAGE_API_KEY");
const db = createClient(process.env.AMPLIFY_BACKEND_URL, {
  awsCredentialsProvider: fromNodeProviderChain(), db: { timeout: 15000, retry: false },
});
const s3 = new S3Client({ region: process.env.BUCKET_REGION ?? process.env.AWS_REGION });
let failed = 0;
for (let offset = 0; ; offset += 100) {
  const res = await db.from("docs").select("*").order("id").range(offset, offset + 99);
  if (res.error) throw new Error("Document listing failed");
  for (const doc of res.data) {
    if (!execute) {
      console.log(JSON.stringify({ id: doc.id, title: doc.title, pages: doc.page_count, action: "would_index" }));
      continue;
    }
    try {
      const rows = [];
      for (let at = 0; ; at += 500) {
        const part = await db.from("doc_pages").select("page, content")
          .eq("doc_id", doc.id).order("page").range(at, at + 499);
        if (part.error) throw new Error("page_read_failed");
        rows.push(...part.data);
        if (part.data.length < 500) break;
      }
      const pageCount = rows.reduce((n, row) => Math.max(n, row.page), doc.page_count ?? 0);
      if (!Number.isInteger(pageCount) || pageCount < 0 || pageCount > 3000)
        throw new Error("manual_page_limit");
      let pages = Array.from({ length: pageCount }, () => "");
      for (const row of rows) pages[row.page - 1] = row.content;
      if (!pages.length && doc.content) pages = [doc.content];
      let bytes;
      if (doc.s3_key) {
        if (!process.env.BUCKET_NAME) throw new Error("bucket_required_for_stored_file");
        const object = await s3.send(new GetObjectCommand({
          Bucket: process.env.BUCKET_NAME, Key: doc.s3_key,
        }));
        if ((object.ContentLength ?? 0) > 40 * 1024 * 1024)
          throw new Error("manual_size_limit");
        bytes = await object.Body.transformToByteArray();
        pages = (await readDocText(bytes, doc.file_name ?? "", object.ContentType ?? ""))?.pages ?? [];
      } else if (doc.file_name) {
        // Legacy text-only imports may inherit coverage only if the stored
        // page text exactly matches extraction of the approved local PDF.
        const root = path.resolve(process.env.TECHNICIAN_MANUALS || "manuals");
        const local = path.resolve(root, doc.file_name);
        if (local.startsWith(root + path.sep)) {
          try {
            const candidate = new Uint8Array(readFileSync(local));
            const parsed = await readDocText(candidate, doc.file_name, "application/pdf");
            if (JSON.stringify(parsed?.pages) === JSON.stringify(pages)) bytes = candidate;
          } catch { /* Nonlocal/manual-finder documents remain unverified. */ }
        }
      }
      const result = await indexDocument(db, {
        id: doc.id, title: doc.title, pages,
        documentHash: bytes ? hash(bytes) : hash(JSON.stringify(pages)),
        verified: bytes ? verifiedManual(bytes, doc.file_name ?? "") : null,
      });
      console.log(JSON.stringify({ id: doc.id, ...result }));
    } catch {
      failed++;
      console.error(JSON.stringify({ id: doc.id, status: "failed", action: "retry_backfill" }));
    }
  }
  if (res.data.length < 100) break;
}
process.exitCode = failed ? 1 : 0;
