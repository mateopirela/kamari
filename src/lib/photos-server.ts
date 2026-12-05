/**
 * Repair photos in S3. Only import this from route handlers.
 * BUCKET_NAME and BUCKET_REGION come from the Amplify S3 integration.
 */
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const Bucket = process.env.BUCKET_NAME;
export const photoStorageConfigured = () => Boolean(Bucket);

let s3: S3Client | undefined;
const client = () => (s3 ??= new S3Client({ region: process.env.BUCKET_REGION }));

/** Splits an image data URL; null for anything that isn't a small web image. */
export function parseImage(dataUrl: string) {
  const m = /^data:(image\/(jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) return null;
  return { contentType: m[1], extension: m[2] === "jpeg" ? "jpg" : m[2], body: Buffer.from(m[3], "base64") };
}

export async function putPhoto(key: string, body: Buffer, contentType: string) {
  await client().send(new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType }));
}

export async function deletePhoto(key: string) {
  await client().send(new DeleteObjectCommand({ Bucket, Key: key }));
}

/** How long a display link works. The browser asks again before it runs out. */
export const URL_TTL_SECONDS = 3600;

export const photoUrl = (key: string) =>
  getSignedUrl(client(), new GetObjectCommand({ Bucket, Key: key }), {
    expiresIn: URL_TTL_SECONDS,
  });
