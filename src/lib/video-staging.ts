/**
 * Where a video waits on its way from the browser to Percia. Only import this
 * from route handlers.
 *
 * Hosting caps a request at 6 MB and Percia takes a file in 16 MB parts, so
 * the browser sends each part as a few small pieces. The pieces are kept in
 * the app's S3 bucket under video-staging/ only until the part they belong to
 * has been passed on to Percia.
 */
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

const Bucket = process.env.BUCKET_NAME;
export const videoStagingConfigured = () => Boolean(Bucket);

let s3: S3Client | undefined;
const client = () => (s3 ??= new S3Client({ region: process.env.BUCKET_REGION }));

/** Size of each piece the browser sends: under the 6 MB request cap. */
export const PIECE_BYTES = 4 * 1024 * 1024;

const pad = (n: number) => String(n).padStart(5, "0");
const prefix = (uploadId: string, part: number) => `video-staging/${uploadId}/${pad(part)}/`;

export async function putPiece(uploadId: string, part: number, piece: number, body: Uint8Array) {
  await client().send(
    new PutObjectCommand({ Bucket, Key: `${prefix(uploadId, part)}${pad(piece)}`, Body: body }),
  );
}

async function keys(Prefix: string) {
  const res = await client().send(new ListObjectsV2Command({ Bucket, Prefix }));
  return (res.Contents ?? []).map((o) => o.Key!).sort();
}

/** The pieces of one part joined in order, or null when none have arrived. */
export async function readPart(uploadId: string, part: number) {
  const found = await keys(prefix(uploadId, part));
  if (!found.length) return null;
  const pieces = await Promise.all(
    found.map(async (Key) => {
      const res = await client().send(new GetObjectCommand({ Bucket, Key }));
      return res.Body!.transformToByteArray();
    }),
  );
  const whole = new Uint8Array(pieces.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of pieces) {
    whole.set(p, at);
    at += p.byteLength;
  }
  return whole;
}

/** Remove a part's pieces, or everything staged for the upload when no part is given. */
export async function clearStaged(uploadId: string, part?: number) {
  const found = await keys(part ? prefix(uploadId, part) : `video-staging/${uploadId}/`);
  if (found.length)
    await client().send(
      new DeleteObjectsCommand({ Bucket, Delete: { Objects: found.map((Key) => ({ Key })) } }),
    );
}
