# Diagnostic conversations

Evaluation data for the repair agent: one technician ↔ agent diagnostic
conversation per machine in `manuals/`, in `conversations/`. Every
step, spec and part number comes from that machine's service manual, cited by
section and page. Use them to:

- **Validate the agent:** replay the technician (`user`) turns and compare the
  agent's answers with the reference `agent` turns and their `sources`.
- **Validate note-taking:** run the conversation through the notes extractor
  and compare its output with `expected_notes`.
- **Seed the knowledge base:** `knowledge` holds the manual facts each
  conversation relies on, one per entry, with the page to check it against.

| File | Machine | Fault | Root cause |
|---|---|---|---|
| [`conversations/frymaster-2424e-high-limit-trip.json`](conversations/frymaster-2424e-high-limit-trip.json) | Frymaster 2424E electric fryer | Heats until high-limit trips, heat light ON | Temperature probe open |
| [`conversations/hoshizaki-cf1b-fs-evaporator-frozen.json`](conversations/hoshizaki-cf1b-fs-evaporator-frozen.json) | Hoshizaki CF1B-FS reach-in freezer | "Hi" alarm, evaporator frozen | Defrost thermostat open |
| [`conversations/ice-o-matic-ice0500-no-harvest.json`](conversations/ice-o-matic-ice0500-no-harvest.json) | Ice-O-Matic ICE0500HA5 cuber | Does not enter harvest | High temperature safety control open |
| [`conversations/turbochef-g5-f2-low-temp.json`](conversations/turbochef-g5-f2-low-temp.json) | TurboChef G5 rapid cook oven | F2 Low Temp | Convection element open |
| [`conversations/merrychef-ec402s-magnetron-overheat.json`](conversations/merrychef-ec402s-magnetron-overheat.json) | Merrychef EC402s combi oven | Magnetron 1 Overheat | Cooling fan failed, filters blocked |

Real conversations from finished repairs are converted to this same format
in [`conversation-logs/`](../conversation-logs/README.md).

## Format

In brief (the schema and the guide are authoritative):

```jsonc
{
  "schema_version": 1,
  "id": "…",
  "equipment": {
    "manufacturer": "…", "model": "…", "family": "…",
    "category": "Fryer | Refrigeration | Ice machine | Oven",  // the app's repair categories
    "manual": "manuals/<file>.pdf"
  },
  "scenario": { "reported_issue", "symptom", "root_cause", "resolution", "difficulty" },
  "conversation": [
    // role matches chat_messages.role: "user" is the technician, "agent" the assistant.
    { "turn": 1, "role": "user",  "text": "…" },
    { "turn": 2, "role": "agent", "text": "…", "sources": ["<manual> <section>, p. <page>"] }
  ],
  // What a good note-taker should record. kind: finding | action | measurement | part | next_step.
  // minutes appears when the technician says how long the work took.
  "expected_notes": [{ "kind": "…", "text": "…", "minutes": 90 }],
  "knowledge": [{ "fact": "…", "source": { "section": "…", "page": "…" } }],
  "source_notes": "optional: where the manual contradicts itself"
}
```

Some turns are traps on purpose:
- **Noise:** a `[background noise]` transcription (fryer, turn 5) that should produce no note.
- **Red herring:** symptoms the manual calls normal (fryer melt cycle, turns 3–4), to be noted as normal rather than as a fault.
- **Off-manual question:** a question the manual doesn't answer (TurboChef, turns 7–8), where the agent should say so instead of guessing.

Page numbers are the manuals' printed page numbers, not PDF page indexes.

The schema is in [`schema/`](schema/diagnostic-conversation.schema.json). The
**[usage guide](GUIDE.md)** covers validation,
replaying a conversation against the agent, scoring note-taking, loading the
facts into the knowledge base and writing new conversations. Validate with:

```bash
npx --yes ajv-cli@5.0.0 validate --spec=draft2020 -s eval-data/schema/diagnostic-conversation.schema.json -d "eval-data/conversations/*.json"
```

```bash
node eval-data/check-conversations.mjs
```
