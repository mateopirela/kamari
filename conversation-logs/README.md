# Conversation logs

Real technician–agent conversations from finished repairs, in the same format as the evals in [eval-data/](../eval-data/README.md). The format is defined by [the schema](../eval-data/schema/diagnostic-conversation.schema.json) and explained in [the guide](../eval-data/GUIDE.md).

The logs live in the database, in their own table, `conversation_logs` ([migration](../migrations/20261206090000_conversation_logs.sql)). This folder is where you export them to when you need them as files.

## How they are made

When a repair is marked **done**, from its menu or by moving it on the board, the app calls `/api/conversation-log` ([route](../src/app/api/conversation-log/route.ts)). The route answers at once. Afterwards, in the background, it:

1. Reads the repair, its chat, its work notes and its logged agent turns, as the signed-in user.
2. Copies the conversation word for word. Placeholder replies from when no model was connected are dropped, and back-to-back messages from one side are joined. The record starts with the technician and ends with the agent.
3. Finds the machine's manual in `manuals/index.json`, using the repair's machine name or, failing that, a manual the agent retrieved.
4. Asks Claude on Amazon Bedrock to fill in what needs judgement:
   - the scenario: issue, symptom, cause, fix and difficulty
   - which manual pages each agent reply drew on
   - the notes a technician would log
   - the manual facts that came up, each with its section and page

   Claude sees only the manual pages the agent was shown, so every fact traces to a page. For TechnicianAgent turns, which log only their citations, the cited pages are read from the knowledge base (`doc_pages`).
5. Adds one row to `conversation_logs`.

**Ratings.** Each agent reply in the chat has a thumbs up and down. A rated reply's turn in the record carries `"rating": "helpful"` or `"rating": "not_helpful"`. If one turn joins several replies, it's `not_helpful` when any of them was rated down. Claude also sees the ratings, and for a reply rated not helpful it says in `source_notes` what went wrong, where the conversation or pages show it.

If a reply is rated or re-rated after the repair is done, the app logs the repair again. The newest record is copied with the new ratings, without asking Claude again.

The logic is in [src/lib/conversation-log.ts](../src/lib/conversation-log.ts).

**Safe by design:**
- Marking a repair done never waits on this and never fails because of it. A failure is only written to the server log.
- Nothing else reads or writes the table, and no existing table or function was changed.
- The table is append-only. If a repair is reopened, the conversation continues and it's marked done again, a new row is added and the newest one counts. If the conversation hasn't changed, nothing is added.

**Nothing is logged when:**
- there is no complete exchange
- the machine has no manual in `manuals/`
- no manual fact came up

## Getting them out

```bash
npm run export-conversation-logs
```

This writes the newest record of each repair to this folder as `<machine>-<repair id>.json`. Options:
- `--out <folder>`: write somewhere else
- `--since 2026-12-01`: only logs made on or after a date
- `--machine "TurboChef G5 oven"`: only one machine
- `--repair <id>`: only one repair
- `--stdout`: print one JSON array instead of writing files

You can also query the table directly. Each row has `repair_id`, `log_id`, `machine`, `manual`, `model`, `chat_count`, `created_at`, and the record itself in `record`.

## Logging older repairs

Repairs finished before this existed, or before the table was created, can be logged with:

```bash
npm run log-conversations
```

It skips repairs already logged. Options:
- `--repair <id>`: one repair
- `--force`: log again even if unchanged
- `--dry-run`: print what would be sent to Claude without calling it

Both scripts sign in with your AWS login, like `scripts/import-manuals.mjs`. They need `AMPLIFY_BACKEND_URL` and `AWS_REGION`. The logging script also takes `BEDROCK_REGION` and `AI_MODEL_ID` (or `LOG_MODEL_ID`) if set.

## Checking them

After exporting:

```bash
npx --yes ajv-cli@5.0.0 validate --spec=draft2020 -s eval-data/schema/diagnostic-conversation.schema.json -d "conversation-logs/*.json"
```

```bash
node eval-data/check-conversations.mjs conversation-logs
```

The checker flags a log where no agent turn cites the manual. In a real conversation that is a finding to look at, not necessarily a broken file: the agent may have answered from general knowledge.

## How these differ from eval-data

- The conversations are real, so they may wander, stop before a fix, or include the agent getting something wrong. `source_notes` records where the agent's answers and the manual disagree.
- Pages are printed page numbers where known. Otherwise they are written `PDF p. N`, the page index the knowledge base stores.
- Review a log before promoting it into `eval-data/conversations/`. Only promote the ones that make good test cases.
