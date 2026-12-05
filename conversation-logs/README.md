# Conversation logs

Real technician–agent conversations from finished repairs, one JSON file per repair, in the same format as the evals in [eval-data/](../eval-data/README.md). The format is described by [the schema](../eval-data/schema/diagnostic-conversation.schema.json) and explained in [the guide](../eval-data/GUIDE.md).

## Making them

```bash
npm run log-conversations
```

This runs [scripts/log-conversations.mjs](../scripts/log-conversations.mjs). For every repair marked **done** that isn't logged here yet, it:

1. Reads the repair, its chat, its work notes and the logged agent turns from the database.
2. Copies the conversation word for word. Placeholder replies from when no model was connected are dropped, and back-to-back messages from one side are joined. The file starts with the technician and ends with the agent.
3. Finds the machine's manual in `manuals/index.json`, using the repair's machine name or, failing that, a manual the agent retrieved.
4. Asks Claude on Amazon Bedrock, the same model as the app's agent, to fill in what needs judgement:
   - the scenario: issue, symptom, cause, fix and difficulty
   - which manual pages each agent reply drew on
   - the notes a technician would log
   - the manual facts that came up, each with its section and page

   Claude sees only the manual pages the agent was shown during the conversation, so every fact traces to a page. The Bedrock and OpenAI paths log those pages' text. The TechnicianAgent logs only its citations, so for its turns the cited pages are read from the PDFs in `manuals/`.

A repair is also skipped if no manual fact came up, because the schema needs at least one.

A file is named `<machine>-<repair id>.json`. A repair is skipped when:
- it has no complete exchange, or
- its machine has no manual in `manuals/`.

Options:
- `--repair <id>`: one repair, even one that isn't done.
- `--force`: redo files that already exist.
- `--dry-run`: print what would be sent to Claude without calling it.
- `--input file.json`: read one repair's rows from a file instead of the database.

It needs the same setup as `scripts/import-manuals.mjs`:
- an AWS login
- `AMPLIFY_BACKEND_URL`
- `AWS_REGION`
- optionally `BEDROCK_REGION` and `AI_MODEL_ID`

## Checking them

```bash
npx --yes ajv-cli@5.0.0 validate --spec=draft2020 -s eval-data/schema/diagnostic-conversation.schema.json -d "conversation-logs/*.json"
```

```bash
node eval-data/check-conversations.mjs conversation-logs
```

The checker flags a log where no agent turn cites the manual. In a real conversation that is a finding to look at, not necessarily a broken file: the agent may have answered from general knowledge.

## How these differ from eval-data

- The conversations are real, so they may wander, stop before a fix, or include the agent getting something wrong. `source_notes` records where the agent's answers and the manual disagree.
- Pages are printed page numbers where Claude could read them off the page text. Otherwise they are written `PDF p. N`, the page index the knowledge base stores.
- Review a log before promoting it into `eval-data/conversations/`. Only promote the ones that make good test cases.
