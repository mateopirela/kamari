#!/usr/bin/env node
/**
 * Pulls diagnostic-conversation records out of the conversation_logs table, as
 * JSON files in the eval format (eval-data/schema/diagnostic-conversation.schema.json).
 * Only the newest log of each repair is exported.
 *
 *   node scripts/export-conversation-logs.mjs                    # all, to conversation-logs/
 *   node scripts/export-conversation-logs.mjs --out some/folder  # somewhere else
 *   node scripts/export-conversation-logs.mjs --since 2026-12-01 # logged on or after a date
 *   node scripts/export-conversation-logs.mjs --machine "TurboChef G5 oven"
 *   node scripts/export-conversation-logs.mjs --repair <id>
 *   node scripts/export-conversation-logs.mjs --stdout           # one JSON array, no files
 *
 * Then check them, for example:
 *   npx --yes ajv-cli@5.0.0 validate --spec=draft2020 \
 *     -s eval-data/schema/diagnostic-conversation.schema.json -d "conversation-logs/*.json"
 *   node eval-data/check-conversations.mjs conversation-logs
 *
 * Needs AMPLIFY_BACKEND_URL and AWS_REGION and an AWS login, like
 * scripts/log-conversations.mjs.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";

/** @returns {never} */
function fail(message) {
  console.error(message);
  process.exit(1);
}

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const out = flag("out") ?? "conversation-logs";
const since = flag("since");
const machine = flag("machine");
const repair = flag("repair");
const toStdout = args.includes("--stdout");

const backendUrl = process.env.AMPLIFY_BACKEND_URL ?? fail("Set AMPLIFY_BACKEND_URL (see the top of this file).");
if (!process.env.AWS_REGION) fail("Set AWS_REGION to the backend's region, for example us-east-1.");
const db = createClient(backendUrl, { awsCredentialsProvider: fromNodeProviderChain() });

const PAGE = 500;
const rows = [];
for (let from = 0; ; from += PAGE) {
  let query = db.from("conversation_logs").select("repair_id, log_id, created_at, record");
  if (since) query = query.gte("created_at", since);
  if (machine) query = query.eq("machine", machine);
  if (repair) query = query.eq("repair_id", repair);
  const page = await query.order("created_at", { ascending: false }).range(from, from + PAGE - 1);
  if (page.error) fail(page.error.message);
  rows.push(...page.data);
  if (page.data.length < PAGE) break;
}

// Newest first, so the first row seen for a repair is the one to keep.
const newest = new Map();
for (const r of rows) {
  const key = r.repair_id ?? r.log_id;
  if (!newest.has(key)) newest.set(key, r.record);
}
const records = [...newest.values()];

if (toStdout) {
  process.stdout.write(`${JSON.stringify(records, null, 2)}\n`);
} else {
  mkdirSync(out, { recursive: true });
  for (const record of records) writeFileSync(join(out, `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`);
  console.log(`${records.length} conversation log(s) written to ${out}/`);
}
