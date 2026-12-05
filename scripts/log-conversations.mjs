#!/usr/bin/env node
/**
 * Backfills the conversation_logs table: turns finished repairs' conversations
 * into the eval format (see src/lib/conversation-log.ts) and stores them. The
 * app does this on its own when a repair is marked done; use this for repairs
 * finished before that, or to redo one.
 *
 *   node scripts/log-conversations.mjs                 # every done repair not yet logged
 *   node scripts/log-conversations.mjs --repair <id>   # one repair
 *   node scripts/log-conversations.mjs --force         # log again even if unchanged
 *   node scripts/log-conversations.mjs --dry-run       # print what would be sent to Claude
 *
 * Read the logs back out with scripts/export-conversation-logs.mjs.
 *
 * It signs in with your AWS login (which bypasses row level security), like
 * scripts/import-manuals.mjs, so it needs:
 *   AMPLIFY_BACKEND_URL  the environment's backend
 *   AWS_REGION           the backend's region, for example us-east-1
 *   BEDROCK_REGION, AI_MODEL_ID  optional, as for the app's agent
 */
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { SYSTEM, convert, loadRepairData, logRepair, readCitedPages } from "../src/lib/conversation-log.ts";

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
const force = args.includes("--force");
const dryRun = args.includes("--dry-run");
const only = flag("repair");

const backendUrl = process.env.AMPLIFY_BACKEND_URL ?? fail("Set AMPLIFY_BACKEND_URL (see the top of this file).");
if (!process.env.AWS_REGION) fail("Set AWS_REGION to the backend's region, for example us-east-1.");
const db = createClient(backendUrl, { awsCredentialsProvider: fromNodeProviderChain() });

let query = db.from("repairs").select("*");
query = only ? query.eq("id", only) : query.eq("status", "done");
const repairs = await query.order("created_at");
if (repairs.error) fail(repairs.error.message);
if (only && repairs.data.length === 0) fail(`No repair ${only}.`);

let wrote = 0;
let failed = 0;
for (const repair of repairs.data) {
  const label = `${repair.id} (${repair.device})`;
  try {
    if (dryRun) {
      const data = await loadRepairData(db, repair);
      const result = await convert(data, { dryRun: true, readPages: (cited) => readCitedPages(db, cited) });
      console.log("prompt" in result ? `--- ${label}\n${SYSTEM}\n\n${result.prompt}\n` : `skipped ${label}: ${result.skipped}`);
      continue;
    }
    const result = await logRepair(db, repair, { force });
    if ("skipped" in result) console.log(`skipped ${label}: ${result.skipped}`);
    else {
      console.log(`logged ${label} as ${result.logId}`);
      wrote++;
    }
  } catch (e) {
    console.error(`failed ${label}: ${e.message}`);
    failed++;
  }
}
if (wrote) console.log(`\n${wrote} logged. Export them with: node scripts/export-conversation-logs.mjs`);
process.exit(failed ? 1 : 0);
