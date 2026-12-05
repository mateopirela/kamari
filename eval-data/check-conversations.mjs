#!/usr/bin/env node
/**
 * Checks the diagnostic conversations in eval-data/conversations for what the
 * JSON Schema can't express. Run the schema check first (see
 * eval-data/GUIDE.md), then:
 *
 *   node eval-data/check-conversations.mjs
 *   node eval-data/check-conversations.mjs conversation-logs   # another folder
 *
 * Exits 1 when any file has a problem.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

const DIR = process.argv[2] ?? "eval-data/conversations";
const files = readdirSync(DIR).filter((f) => f.endsWith(".json"));
let failed = 0;

for (const file of files) {
  const problems = [];
  let doc;
  try {
    doc = JSON.parse(readFileSync(join(DIR, file), "utf8"));
  } catch (e) {
    console.log(`✗ ${file}\n  - not valid JSON: ${e.message}`);
    failed++;
    continue;
  }

  if (doc.id !== basename(file, ".json"))
    problems.push(`id "${doc.id}" doesn't match the file name`);

  if (doc.equipment?.manual && !existsSync(doc.equipment.manual))
    problems.push(`manual ${doc.equipment.manual} isn't in the repo`);

  const turns = doc.conversation ?? [];
  turns.forEach((t, i) => {
    if (t.turn !== i + 1) problems.push(`turn ${i + 1} is numbered ${t.turn}`);
  });
  if (turns[0]?.role !== "user") problems.push("the first turn must be the technician (user)");
  for (let i = 1; i < turns.length; i++)
    if (turns[i].role === turns[i - 1].role)
      problems.push(`turns ${i} and ${i + 1} are both ${turns[i].role}; roles must alternate`);
  if (turns.length && turns.at(-1).role !== "agent")
    problems.push("the last turn must be the agent");

  const citing = turns.filter((t) => t.role === "agent" && t.sources?.length).length;
  if (citing === 0) problems.push("no agent turn cites the manual");

  const seen = new Set();
  for (const k of doc.knowledge ?? []) {
    if (seen.has(k.fact)) problems.push(`duplicate knowledge fact: "${k.fact.slice(0, 60)}…"`);
    seen.add(k.fact);
  }

  if (problems.length) {
    failed++;
    console.log(`✗ ${file}\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  } else {
    console.log(`✓ ${file} (${turns.length} turns, ${doc.expected_notes.length} notes, ${doc.knowledge.length} facts)`);
  }
}

process.exit(failed ? 1 : 0);
