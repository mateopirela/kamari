/**
 * Loads manuals into the knowledge base from this machine: stores each file in
 * S3, reads its text and adds the document with one row per page.
 *
 *   node scripts/import-manuals.mjs manuals/                 # every PDF listed in manuals/index.json
 *   node scripts/import-manuals.mjs some.pdf --title "..." --category Oven
 *   uv run python -m manual_finder BRAND MODEL | node scripts/import-manuals.mjs --from-finder --category Oven
 *
 * It signs in to the backend with your AWS login (which bypasses row level
 * security), so it needs:
 *   AMPLIFY_BACKEND_URL  the environment's backend, from
 *                        aws amplifygen3 deployment get --id <id> --env <env> --output json
 *   AWS_REGION           the backend's region (us-east-1)
 *   BUCKET_NAME, BUCKET_REGION  optional. Without them the text is loaded but
 *                        the file is not stored, so it cannot be opened in the app.
 *
 * A file already in the knowledge base (same file name) is skipped. If it was
 * loaded before there was a bucket, a later run with BUCKET_NAME set stores
 * its file.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { pageRows, readDocText } from "../src/lib/doc-text.ts";
import { hash, indexDocument, verifiedManual } from "../src/lib/manual-index.ts";

const CATEGORIES = ["Oven", "Refrigeration", "Ice machine", "Fryer", "Dishwasher", "Control board", "Other"];

/** @returns {never} */
function fail(message) {
  console.error(message);
  process.exit(1);
}

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const title = flag("title");
const category = flag("category");
const source = flag("source");
const fromFinder = args.includes("--from-finder");
if (fromFinder) args.splice(args.indexOf("--from-finder"), 1);

const backendUrl = process.env.AMPLIFY_BACKEND_URL ?? fail("Set AMPLIFY_BACKEND_URL (see the top of this file).");
if (!process.env.AWS_REGION) fail("Set AWS_REGION to the backend's region, for example us-east-1.");
if (category && !CATEGORIES.includes(category)) fail(`--category must be one of: ${CATEGORIES.join(", ")}`);

/** The files to load, each as { path, title, category, source }. */
function entries() {
  if (fromFinder) {
    // The JSON manual_finder prints: { outcome, kind, brand, model, path, ... }.
    const found = JSON.parse(readFileSync(0, "utf8"));
    if (found.outcome !== "accepted" || !found.path) fail(`manual_finder found nothing (${found.outcome}).`);
    return [
      {
        path: found.path,
        title: title ?? `${found.brand} ${found.model} ${found.kind === "service" ? "service" : "owner's"} manual`,
        category: category ?? fail("--category is required with --from-finder."),
        source: source ?? found.brand ?? "Manual finder",
      },
    ];
  }
  if (args.length === 0) fail("Give a folder with an index.json, or PDF files.");
  return args.flatMap((arg) => {
    if (!statSync(arg).isDirectory())
      return [
        {
          path: arg,
          title: title ?? basename(arg).replace(/\.[^.]+$/, ""),
          category: category ?? fail("--category is required for a single file."),
          source: source ?? "Imported",
        },
      ];
    const index = JSON.parse(readFileSync(join(arg, "index.json"), "utf8"));
    const listed = Object.entries(index).map(([name, meta]) => ({
      path: join(arg, name),
      title: meta.title,
      category: meta.category,
      source: meta.source ?? "Imported",
    }));
    for (const name of readdirSync(arg))
      if (/\.pdf$/i.test(name) && !index[name]) console.warn(`skipped ${name}: not in index.json`);
    return listed;
  });
}

const db = createClient(backendUrl, {
  awsCredentialsProvider: fromNodeProviderChain(), db: { timeout: 15000, retry: false },
});
const bucket = process.env.BUCKET_NAME;
const s3 = bucket ? new S3Client({ region: process.env.BUCKET_REGION ?? process.env.AWS_REGION }) : null;
if (!bucket) console.warn("BUCKET_NAME is not set: loading text only, the files will not be stored.");

let failed = 0;
for (const entry of entries()) {
  const fileName = basename(entry.path);
  try {
    if (!CATEGORIES.includes(entry.category)) throw new Error(`unknown category "${entry.category}"`);
    const existing = await db.from("docs").select("id, s3_key").eq("file_name", fileName).limit(1);
    if (existing.error) throw new Error(existing.error.message);
    const present = existing.data[0];
    if (present && (present.s3_key || !s3)) {
      console.log(`skipped ${fileName}: already in the knowledge base`);
      continue;
    }

    const bytes = new Uint8Array(readFileSync(entry.path));
    const key = s3 ? `docs/${crypto.randomUUID()}/${fileName.replace(/[^A-Za-z0-9._ -]/g, "")}` : null;
    if (s3 && key)
      await s3.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, ContentType: "application/pdf" }),
      );
    if (present) {
      // Loaded earlier as text only: its file is stored now.
      const linked = await db.from("docs").update({ s3_key: key }).eq("id", present.id);
      if (linked.error) throw new Error(linked.error.message);
      console.log(`stored the file of ${fileName}`);
      continue;
    }

    const pages = (await readDocText(bytes, fileName, "application/pdf"))?.pages ?? null;

    const added = await db
      .from("docs")
      .insert({
        title: entry.title,
        kind: "manual",
        category: entry.category,
        source: entry.source,
        s3_key: key,
        file_name: fileName,
        page_count: pages?.length ?? null,
      })
      .select("id");
    if (added.error) throw new Error(added.error.message);
    const id = added.data[0].id;

    const rows = pageRows(id, pages ?? []);
    for (let i = 0; i < rows.length; i += 50) {
      const saved = await db.from("doc_pages").insert(rows.slice(i, i + 50));
      if (saved.error) {
        // Leave nothing half-loaded: the next run starts this file again.
        await db.from("docs").delete().eq("id", id);
        throw new Error(saved.error.message);
      }
    }
    console.log(`added ${fileName}: ${rows.length} of ${pages?.length ?? 0} pages with text${key ? "" : " (file not stored)"}`);
    const indexed = await indexDocument(db, {
      id, title: entry.title, pages: pages ?? [], documentHash: hash(bytes),
      verified: verifiedManual(bytes, fileName),
    });
    console.log(`hybrid index ${fileName}: ${indexed.status} (${indexed.chunks} chunks)`);
  } catch (e) {
    failed++;
    console.error(`failed ${fileName}: ${e instanceof Error ? e.message : e}`);
  }
}
process.exit(failed ? 1 : 0);
