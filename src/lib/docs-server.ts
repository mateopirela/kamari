/**
 * Knowledge-base files in S3, under docs/ in the same bucket as repair photos.
 * Only import this from route handlers.
 *
 * A request body is capped at 6 MB and manuals are often larger, so the
 * browser sends a file in pieces. Each piece is stored as its own object under
 * docs/<upload>/parts/, and the finishing request joins them into the file.
 */
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const Bucket = process.env.BUCKET_NAME;
export const docStorageConfigured = () => Boolean(Bucket);

let s3: S3Client | undefined;
const client = () => (s3 ??= new S3Client({ region: process.env.BUCKET_REGION }));

export const MAX_DOC_BYTES = 40 * 1024 * 1024;
/** Size of each piece the browser sends: under the 6 MB request cap. */
export const PART_BYTES = 4 * 1024 * 1024;
export const MAX_PARTS = Math.ceil(MAX_DOC_BYTES / PART_BYTES);

export const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const partKey = (uploadId: string, part: number) =>
  `docs/${uploadId}/parts/${String(part).padStart(3, "0")}`;

/** A file name safe to use in an object key and a download header. */
export const safeFileName = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9._ -]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(-120) || "document";

export const docKey = (uploadId: string, fileName: string) =>
  `docs/${uploadId}/${safeFileName(fileName)}`;

export async function putPart(uploadId: string, part: number, body: Uint8Array) {
  await client().send(new PutObjectCommand({ Bucket, Key: partKey(uploadId, part), Body: body }));
}

async function bytesOf(key: string) {
  const res = await client().send(new GetObjectCommand({ Bucket, Key: key }));
  return res.Body!.transformToByteArray();
}

async function partKeys(uploadId: string) {
  const res = await client().send(
    new ListObjectsV2Command({ Bucket, Prefix: `docs/${uploadId}/parts/` }),
  );
  return (res.Contents ?? []).map((o) => ({ key: o.Key!, size: o.Size ?? 0 }));
}

/** Removes the pieces of an upload, finished or abandoned. */
export async function deleteParts(uploadId: string) {
  const parts = await partKeys(uploadId);
  if (parts.length)
    await client().send(
      new DeleteObjectsCommand({ Bucket, Delete: { Objects: parts.map((p) => ({ Key: p.key })) } }),
    );
}

/**
 * Joins an upload's pieces into the file at `key` and returns its bytes.
 * Null when there are no pieces, one is missing, or the total is over the cap.
 */
export async function assemble(uploadId: string, key: string, contentType: string) {
  const parts = (await partKeys(uploadId)).sort((a, b) => a.key.localeCompare(b.key));
  const total = parts.reduce((n, p) => n + p.size, 0);
  const inOrder = parts.every((p, i) => p.key === partKey(uploadId, i + 1));
  if (!parts.length || !inOrder || total > MAX_DOC_BYTES) return null;

  const body = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    const piece = await bytesOf(p.key);
    body.set(piece, at);
    at += piece.byteLength;
  }
  await client().send(new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType }));
  return body;
}

export async function deleteDocFile(key: string) {
  await client().send(new DeleteObjectCommand({ Bucket, Key: key }));
}

/** How long a link to open a document works. */
export const DOC_URL_TTL_SECONDS = 900;

export const docUrl = (key: string, fileName: string) =>
  getSignedUrl(
    client(),
    new GetObjectCommand({
      Bucket,
      Key: key,
      ResponseContentDisposition: `inline; filename="${safeFileName(fileName)}"`,
    }),
    { expiresIn: DOC_URL_TTL_SECONDS },
  );
