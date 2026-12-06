# Agents

Kitchen-equipment agent stack under `agents/`.

| Package | Role |
| --- | --- |
| [`manual_finder`](manual_finder/) | Find and judge a service/owner manual PDF for a brand + model — [package README](manual_finder/README.md) |
| [`manual_ingest`](manual_ingest/) | Watch the manuals inbox, chunk, embed, and index into Postgres/pgvector — [package README](manual_ingest/README.md) |
| [`technician`](technician/) | Model-specific troubleshooting answers with page-level citations — [package README](technician/README.md) |

Design notes for the finder live in
[`docs/superpowers/specs/2026-12-05-manual-finder-agent-design.md`](../docs/superpowers/specs/2026-12-05-manual-finder-agent-design.md).

## manual_finder flow

Icecat is tried first for an owner manual. On miss or rejection, a smolagents
`ToolCallingAgent` searches the web, fetches pages, and downloads PDF
candidates. Every final answer is gated by a two-stage judge (cheap PDF checks,
then an LLM verdict). Accepted manuals are copied into the ingest inbox
(`manuals/`) with a sidecar; traces go to LangSmith.

```mermaid
graph TD
  CLI["CLI brand + model"] --> Find["find_manual"]
  Find --> Ice["Icecat owner lookup"]
  Ice -->|PDF found| Judge
  Ice -->|miss / reject| Agent["ToolCallingAgent"]

  Agent --> Search["web_search SerpAPI"]
  Agent --> Fetch["fetch_page"]
  Agent --> DL["download_pdf"]
  Search --> Agent
  Fetch --> Agent
  DL --> Cand["candidates in downloads/run"]
  Cand --> Agent
  Agent -->|final_answer candidate_id| Judge["Judge"]

  Judge --> S1["Stage 1 code checks"]
  S1 -->|fail| Reject["reject + hint"]
  S1 -->|pass| S2["Stage 2 LLM verdict"]
  S2 -->|fail / early owner-family| Reject
  Reject --> Agent
  S2 -->|accept| Out["ManualResult"]

  Out -->|accepted| Inbox["ingest inbox manuals/"]
  Out -->|not_found / provider_error| JSON["stdout JSON + exit code"]
  Inbox --> JSON
  Find -.->|traces| LS["LangSmith"]
```

![manual_finder architecture](manual_finder/diagrams/manual-finder-flow.png)

Editable source and assets live under
[`manual_finder/diagrams/`](manual_finder/diagrams/)
(`.mmd`, `.excalidraw`, `.svg`, `.png`).
