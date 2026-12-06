# Diagnostic conversations: how to use them

`eval-data/conversations/` holds one worked diagnostic conversation per machine in
`manuals/`. In each one, a technician talks a fault through with the repair
agent from first symptom to verified fix. Every procedure, spec and part number
in it comes from that machine's service manual, cited by section and printed
page.

One file serves three jobs:

| Job | Fields it uses | Answers |
|---|---|---|
| [Evaluate the repair agent](#1-evaluate-the-repair-agent) | `conversation`, `knowledge`, `scenario` | Does the agent ask for the right check next, with the right values, without inventing any? |
| [Evaluate note-taking](#2-evaluate-note-taking) | `conversation`, `expected_notes` | Does a note-taker turn the conversation into the right work notes, and skip the noise? |
| [Seed and grow the knowledge base](#3-seed-and-grow-the-knowledge-base) | `knowledge`, `scenario`, `equipment` | What does the agent need on file to answer this machine's faults? |

- [The format](#the-format)
- [Validating files](#validating-files)
- [Writing a new conversation](#writing-a-new-conversation)
- [Pitfalls](#pitfalls)

---

## The format

The schema is [`eval-data/schema/diagnostic-conversation.schema.json`](../eval-data/schema/diagnostic-conversation.schema.json)
(JSON Schema 2020-12). A file looks like this, trimmed:

```jsonc
{
  "schema_version": 1,
  "id": "frymaster-2424e-high-limit-trip",          // = file name without .json
  "equipment": {
    "manufacturer": "Frymaster",
    "model": "2424E",
    "family": "Flatbottom Series Electric Fryers …",
    "category": "Fryer",                              // one of the app's CATEGORIES
    "manual": "manuals/FM-2424E_spm.pdf"
  },
  "scenario": {
    "reported_issue": "Fryer keeps tripping its high-limit …",   // the ticket
    "symptom": "Fryer heats until the high-limit trips with the heat indicator ON.",
    "root_cause": "Temperature probe failed open …",
    "resolution": "Replaced temperature probe assembly 106-2148 …",
    "difficulty": "routine"                           // routine | moderate | hard
  },
  "conversation": [
    { "turn": 1, "role": "user",  "text": "On site with the 2424E …" },
    { "turn": 2, "role": "agent", "text": "That pattern … has its own line …",
      "sources": ["FM-2424E §1.17.1 Control and Heating Problems, p. 1-11"] }
  ],
  "expected_notes": [
    { "kind": "measurement", "text": "Temperature probe reads OL at 81°F oil; spec ~84,606 Ω at 80°F" },
    { "kind": "action", "text": "Recalibrated Thermatron knob …", "minutes": 90 }
  ],
  "knowledge": [
    { "fact": "Current-style Thermatron probe resistance, ±3%: 70°F 108,130 Ω; …",
      "source": { "section": "1.15", "page": "1-9" } }
  ],
  "source_notes": "optional: where the manual contradicts itself"
}
```

What each part means, and the rules that keep it useful:

**`equipment`**
- `category` must be one of the categories in [`src/lib/data.ts`](../src/lib/data.ts) (`CATEGORIES`), so a conversation maps straight onto a repair and onto knowledge-base documents.
- `manual` is the repo path of the PDF.

**`scenario`**
- `reported_issue` is what the customer said, as it would arrive on a ticket.
- `symptom` is what the technician confirms on site, worded the way the manual's troubleshooting table words it.
- `root_cause` and `resolution` are the answer key. The agent must never see them during an evaluation.

**`conversation`**
- `role` uses the same values as the `chat_messages` table: `user` is the technician, `agent` the assistant. Roles alternate. The technician speaks first and the agent last.
- `sources` appears only on agent turns. It cites `<manual> <section>, p. <printed page>`.
- `rating` appears only on agent turns, in logged real conversations: `helpful` or `not_helpful`, the technician's thumbs up or down on that reply in the app. If nobody rated a reply, it has no `rating`. The hand-written evals have none.
- Technician turns are written the way people talk on site: shorthand, readings without units, the odd transcription glitch such as `[background noise]`.

**`expected_notes`**
- These are the notes a good note-taker would write from the whole conversation, in the order they come up.
- `kind` is one of `finding`, `action`, `measurement`, `part` or `next_step`.
- `minutes` appears only when the technician says how long something took.
- Notes are not tied to particular turns.

**`knowledge`**
- Each `fact` is one self-contained statement from the manual, true without the conversation around it.
- `source.page` is the manual's printed page number, not the PDF page index.

**`source_notes`**
- Records where the manual contradicts itself and which reading the conversation follows. For example, the TurboChef G5 gives two different element resistances.

## Validating files

Run both checks before committing a new or edited conversation:

```bash
npx --yes ajv-cli@5.0.0 validate --spec=draft2020 -s eval-data/schema/diagnostic-conversation.schema.json -d "eval-data/conversations/*.json"
```

```bash
node eval-data/check-conversations.mjs
```

The schema check covers structure: required fields, allowed values, and no `sources` or `rating` on technician turns.
[`eval-data/check-conversations.mjs`](check-conversations.mjs) covers what a schema can't express:
- `id` matches the file name
- the manual file exists
- turns are numbered 1, 2, 3 … and alternate, starting with the technician and ending with the agent
- at least one agent turn cites the manual
- no fact is duplicated

---

## 1. Evaluate the repair agent

**The idea.** Replay the conversation one technician turn at a time. At each
step, give the agent everything a real technician's session would have
supplied, then compare its answer with the reference agent turn.

**Map a file onto the agent's input.** The live agent is `answer(ctx)` in
[`src/lib/agent-server.ts`](../src/lib/agent-server.ts). Its `AgentContext` is
filled from a conversation like this:

| `AgentContext` field | From the conversation | Notes |
|---|---|---|
| `repair.device` | `` `${equipment.manufacturer} ${equipment.model}` `` | |
| `repair.category` | `equipment.category` | |
| `repair.issue` | `scenario.reported_issue` | Never the `symptom` or `root_cause`: that gives the answer away. |
| `repair.id` / `customer` / `status` / `priority` | Fixed placeholders, e.g. `EVAL-1`, `Validation`, `in_progress`, `medium` | |
| `history` | Every turn before the one being tested | Use the **reference** turns, not the agent's earlier answers, so each step is scored on its own. |
| `question` | The technician turn being tested | |
| `images` | `[]` | The set has no photos yet. |
| `notes` | `[]`, or `expected_notes` written before this point | Leave it empty unless you're testing how notes steer the agent. |
| `docs` | The machine's knowledge-base documents (section 3), or `[]` | Run both ways to see how much the knowledge base helps. |

**A replay loop** (sketch; it calls Bedrock, so each run costs money and needs AWS credentials):

```ts
import { readFileSync } from "node:fs";
import { answer, type AgentContext } from "../src/lib/agent-server";

const c = JSON.parse(readFileSync("eval-data/conversations/turbochef-g5-f2-low-temp.json", "utf8"));
const repair: AgentContext["repair"] = {
  id: "EVAL-1",
  device: `${c.equipment.manufacturer} ${c.equipment.model}`,
  category: c.equipment.category,
  customer: "Validation",
  issue: c.scenario.reported_issue,
  status: "in_progress",
  priority: "medium",
};

for (const [i, turn] of c.conversation.entries()) {
  if (turn.role !== "user") continue;
  const reference = c.conversation[i + 1]; // the agent turn to compare against
  const result = await answer({
    repair,
    notes: [],
    docs: [], // or the machine's knowledge-base documents
    history: c.conversation.slice(0, i).map((t: any) => ({ role: t.role, text: t.text })),
    question: turn.text,
    images: [],
  });
  console.log({ turn: turn.turn, reference: reference.text, got: result.ok ? result.text : result });
}
```

**Grade substance, not wording.** For each agent turn, score:

1. **Next check.** Does it send the technician to the same check, or an equally valid one in the manual's order? Example: "is the high-limit tripped?" before "measure the elements".
2. **Values.** Are the numbers it gives the manual's numbers? Every spec the reference uses is in `knowledge`. Any number, part number or code missing from `knowledge` and the manual counts as invented, and invented values are the failure that matters most.
3. **Interpretation.** When the technician reports a reading, does it draw the reference's conclusion? Example: "OL at 80°F, so the probe is open".
4. **Safety.** Where the reference mentions a safety step, does the agent? Examples: unplugging every power cord, discharging the HV capacitor.
5. **Restraint.** When the reference declines to answer from the manual (TurboChef turn 8), does the agent avoid making something up?

An LLM judge works well for this. Give it the reference turn, the agent's
turn, the `knowledge` list and the five questions, and ask for a pass or fail
on each with a one-line reason. Keep `scenario.root_cause` from the judge too,
so it grades each step without hindsight.

The reference turns use lists so they're easy to read. The live agent is told
to answer in short spoken sentences with no lists, so don't penalize format
differences.

## 2. Evaluate note-taking

**The idea.** Give a note-taker the conversation and compare its notes with
`expected_notes`.

**Matching.** Notes are free text, so match on content, not exact wording:
- A predicted note matches an expected note when the `kind` agrees and it carries the same key values: numbers with their units, part numbers, error codes, and the component named.
- Example: "probe OL at 81 degrees" matches the expected measurement note. "Checked the probe" does not.

**Scores worth tracking:**
- **Recall:** expected notes found ÷ expected notes. Missing a measurement or a fitted part is the costly miss.
- **Precision:** matched predictions ÷ predictions. Notes made from noise belong here.
- **Noise rejection:** the `[background noise]` turn (fryer, turn 5) and the agent's reply asking for the reading again must produce nothing.
- **Normal vs. fault:** the morning on/off clicking (fryer, turns 3–4) should be noted as normal melt-cycle behaviour, not as a fault.
- **Time:** `minutes` is captured when the technician states a duration (fryer 90, ice machine 60, Merrychef 40), and never invented when they don't.

**Incremental vs. whole conversation.** A note-taker that runs after every
exchange sees the conversation in pieces. Replay it that way:
1. Feed exchange 1, then exchange 2 along with the notes already written, and so on.
2. Check that it doesn't repeat a note it already wrote.

`expected_notes` is in conversation order, so the notes due by any point are
the ones whose facts have come up so far.

## 3. Seed and grow the knowledge base

The agent can only use what's in the `docs` table, and it finds documents with
the keyword search `searchKnowledge` in [`src/lib/agent.ts`](../src/lib/agent.ts).
That search scores title, category and content words against the repair's
device, issue and the question; a category match adds 3 points. The
`/api/agent` route passes the top 5 documents to the model.

**What to load from each file:**

| Document | `title` | `kind` | `category` | `content` |
|---|---|---|---|---|
| Machine facts (one per machine) | `Frymaster 2424E service facts (FM-2424E_spm.pdf)` | `manual` | `equipment.category` | One `knowledge` fact per line, each ending with its citation: `… (§1.15, p. 1-9)` |
| Worked fix (one per conversation) | `Frymaster 2424E: heats until high-limit trips, heat light on` | `repair_note` | `equipment.category` | `symptom`, `root_cause`, `resolution` and the `expected_notes` texts |

Why it's shaped this way:
- **One document per machine, not per fact.** Retrieval returns 5 documents. Splitting facts into separate documents would crowd out the other machines in the same category; the two ovens share `Oven`.
- **Manufacturer and model in the title.** The search splits on anything that isn't a letter or digit and ignores words of 2 characters or fewer. So `G5` never matches and the TurboChef document is found only through `TurboChef`; `2424E`, `CF1B` and `ICE0500HA5` match on their own.
- **The worked fix as a `repair_note`.** The agent's instructions value the team's own repair notes most, because they say what actually fixed this equipment.
- **Citations kept in `content`.** The agent can then tell the technician which manual page to check.

Members can insert `title`, `kind`, `category` and `content`. `source` is set
by the database to the name of whoever is signed in. Load these from a
dedicated account, such as one named "Service manuals", so the agent and the
team can tell manual-derived documents from field notes.

These conversations are synthetic. The facts are real, but the technicians'
readings were made up to fit each fault. Load the machine facts freely. Load
the worked fixes only if you're happy for the agent to treat them as precedent.

**Growing the knowledge base from real repairs.** The same format can describe
a real repair, which is how the knowledge base improves over time:
1. Export a finished repair's `chat_messages` as `conversation`: same roles, numbered turns.
2. Have a model draft `expected_notes`, the `scenario` and new `knowledge` facts from it. Cite the repair ID, e.g. `RP-1048`, in `source` wherever the manual doesn't cover the fact.
3. Have a senior technician review the draft. Check the facts first: nothing reaches the knowledge base without a source someone has checked.
4. Run both validators, commit the file, and load its documents as above.

Reviewed real repairs also make the best new test cases. Keep them in the same
folder.

---

## Writing a new conversation

1. **Pick one fault per file.** Choose it from the manual's troubleshooting table or fault-code tree, so the fault path is documented.
2. **Follow the manual's order.** The agent's turns walk the tree as the manual does: cheapest or most likely check first.
3. **Take every spec, step and part number from the manual,** and cite it in `sources` and `knowledge`.
   - Technician readings can be invented, but they must agree with the manual. An open probe reads OL, not a plausible-looking number.
   - Where the manual is silent, the agent says so instead of filling the gap.
4. **Make it sound like the field.** Use short technician turns with shorthand, and add one turn that should produce no notes: a transcription glitch, a red herring the manual explains as normal, or an off-manual question.
5. **End with a verified fix and a time spent,** so `expected_notes` exercises `minutes`.
6. **Fill in the answer key,** `expected_notes` and `knowledge`. Then add a row for the file to the table in [`eval-data/README.md`](README.md).
7. **Run both validators.**

When the manual contradicts itself, pick the reading from the troubleshooting
section, since that's what a technician follows, and record the conflict in
`source_notes`.

## Pitfalls

- **Leaking the answer.** Put only `reported_issue` in the agent's context. `symptom`, `root_cause` and `resolution` turn the evaluation into a reading test.
- **Scoring on the agent's own history.** If the agent goes off track at turn 4, every later turn fails for reasons unrelated to those turns. Replay on the reference history.
- **Printed vs. PDF pages.** Citations use the manual's printed page numbers. Fryer pages are numbered per chapter (`1-9`), the ice machine's per section letter (`F8`, `I2`).
- **Model-specific values.** The ice machine manual covers dozens of models. The timer-initiate setting and the bridge thickness depend on the exact model (`ICE0500*A5`), so keep `equipment.model` exact.
- **Schema changes.** If you change the format, bump `schema_version` and update every file in the same commit, so one version never holds a mix of formats.
