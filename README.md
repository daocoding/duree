# Duree

Duree: memory as lived time for AI agents.

Agents are capable inside a single session and amnesiac across them. Duree is the duration they are missing: a shared issue tracker, a shared memory of facts, and an append-only activity ledger, exposed to agents over MCP. Facts are superseded, never erased. Decisions keep their reasons. A turn starts from what already happened.

The name is Bergson's durée: the past carried into the present, rather than stored as a pile of files.

There is no human UI. An agent turn is at most one read (`get_context`) and one write (`commit`). A conflict reply includes the current values, so a retry does not need another read.

## What Phase 1 ships

- A Cloudflare Worker and one SQLite-backed Durable Object per workspace.
- Projects, issues, memory facts, activity events, artifacts, and a monotonic change log.
- Field-level last-writer-wins, required `expect` on status, assignee, and memory supersede, and idempotent `client_txn_id`s.
- Lexical search (FTS5) updated in the same transaction as the write.
- A per-agent daily cap on written changes, and capture health for collectors that write on other agents' behalf.
- Indexed reads and writes throughout, so a request reads about the same number of rows at 10 or 10,000 records. This matters on Cloudflare's free plan, which caps rows read per day.
- MCP tools `get_context`, `commit`, `get`, `changes`, and `describe`.
- A generic activity log and artifact registry, plus an extension point for extra tools, routes, and imports.
- Config with defaults, an example overlay, and a deploy script that validates and renders. This repository does not deploy anything.

Apache-2.0. Code and defaults live here. Account ids, routes, agent rosters, and tokens stay in a private overlay and in Worker secrets.

## Quickstart

```bash
npm install
npm test
npm run dev
```

`npm run dev` starts `wrangler dev`. The committed Worker config is for local use only. Its bootstrap token is the fixture `test-token-not-a-secret`. Do not use that token on a public deploy.

```bash
curl -s http://127.0.0.1:8787/health

curl -s http://127.0.0.1:8787/v1/describe \
  -H "authorization: Bearer test-token-not-a-secret"

curl -s http://127.0.0.1:8787/v1/commit \
  -H "authorization: Bearer test-token-not-a-secret" \
  -H "content-type: application/json" \
  -d '{"client_txn_id":"local-1","changes":[{"op":"issue.create","title":"first issue"}]}'
```

Point an MCP client at `http://127.0.0.1:8787/mcp` with the same bearer token. The handler is stateless `createMcpHandler` (Streamable HTTP).

## Tools

| Tool | Role |
| --- | --- |
| `get_context` | The one read. Ranked issues, memories, activity events, and active projects by last activity, collector capture health, the global version, and changes since the caller's last version. |
| `commit` | The one write. Atomic batch. Stale `expect` returns current values and applies nothing. |
| `get` | Full records when a snippet is not enough. Accepts ids, issue keys, project names, and imported source ids. `history: true` adds the last 50 changes to each record. |
| `changes` | Raw change feed after a sync id. |
| `describe` | Schema, enums, caller, version. |

`commit` ops: `project.create`, `project.set`, `issue.create`, `issue.set`, `issue.comment`, `issue.link`, `memory.add`, `memory.supersede`, `memory.archive`, `event.append`, `artifact.add`, `deck.append`.

`event.append` records an activity entry: `type` (a short lowercase word), `summary`, optional `actor`, `ts`, `project`, `status`, `refs`, `issue`, `supersedes`, and `details`. Entries are append-only. A later event can point at the one it replaces with `supersedes`. Artifacts are `{ path, producer, ts, kind, note, details }`. Unknown artifact fields are kept in `details`. `POST /v1/import` loads JSONL-shaped arrays through `commit`, so a repeated `client_txn_id` replays and a repeated row `id` does not duplicate. `POST /v1/events` and the `list_events` tool page the activity log: omit `cursor` for the first page (default 50, at most 200), then pass `next_cursor`. Order is `ts` descending, then sync id. See [docs/extensions.md](docs/extensions.md).

`issue.set` on `status` and `assignee` requires `expect` (the field's current version). `memory.supersede` requires `expect` and writes a new fact that points at the old one. Description accepts `replace: { anchor, with }` and fails when the anchor is gone.

A project has a `name` (unique, matched without case), a `state` (`backlog`, `planned`, `started`, `paused`, `completed`, `canceled`), a short `description` (at most 255 characters), and long `content`. `project.set` on `content` requires `expect`; every earlier value stays in the change log and comes back from `get` with `history: true`. An issue's `project` must name an existing project, or the write fails, so a typo cannot start a second project. A commit can create a project and then use it, in that order. With `workspace.require_project: true`, every issue must name one. Activity on a project (issue writes, comments, and events or artifacts whose `project` matches its name) moves its `last_activity_at` forward; an older timestamp never moves it back.

The same calls are available as JSON under `/v1/commit`, `/v1/get_context`, `/v1/get`, `/v1/changes`, and `GET /v1/describe`.

Authorship is the token's agent. A payload cannot claim another author. `on_behalf_of` is stored as data, not identity. Tokens are SHA-256 hashed in the Durable Object. `issue_token` and `revoke_token` are admin tools (`POST /admin/tokens` and `POST /admin/tokens/revoke`).

**Copying records from another tracker.** An admin may add `import: { author, at, updated_at?, key? }` to `project.create`, `issue.create`, and `issue.comment`. The record keeps that author and time and is marked `imported: true`; `key` keeps an issue's original number (it must use this hub's prefix), and new issues continue after the highest imported number. Any other token sending `import` gets `403`. Events and artifacts already carry their own `actor`/`producer` and `ts` as data; `created_by` always names the token that wrote them.

**Daily write cap.** Each agent may write `writes.daily_cap` changes per UTC day (default 2000; `0` means no cap). A commit that would pass the cap returns `429` with `error: "quota"` and `quota.resets_at`, and writes nothing, so a client can keep the commit and resend it with the same `client_txn_id`. Replays are free. Admins set a per-agent cap with `issue_token` (`daily_cap`) or `set_daily_cap` (`POST /admin/agents/cap`). `describe` shows the caller's usage.

**Collectors and capture health.** A token minted with `kind: "collector"` writes on other agents' behalf: the event's `actor` is the agent it describes, and `created_by` is the collector. `get_context` lists every collector's last write under `capture`, with `stale: true` after `writes.capture_stale_hours` (default 3) of silence, so a stopped collector is visible instead of looking like a quiet day.

**Clients.** Send your own `User-Agent`. Cloudflare's edge can refuse some library defaults with `403` and the plain-text body `error code: 1010` before the request reaches Duree.

## Config

Every field has a default in [`config/defaults.yaml`](config/defaults.yaml). The typed schema is [`config/schema.ts`](config/schema.ts), and [`config/schema.json`](config/schema.json) is the JSON Schema for editors. Unknown keys and wrong types fail with the field path, before anything is rendered.

[`examples/minimal`](examples/minimal) is a complete overlay with fake values: an issue prefix, a pretend account id, and an agent roster with names and scopes only.

```bash
npm run deploy -- --overlay examples/minimal
```

That validates the overlay, merges it onto the defaults, and writes `dist/wrangler.rendered.json`. It does not deploy. `--apply` runs `wrangler deploy` and refuses the example account id. Set `DUREE_BOOTSTRAP_TOKEN` with `wrangler secret put` on a real account. The rendered file never contains that token, and it never turns on the local dev-auth flag.

A private overlay (not in this repo) should pin `core` and override only what differs. Tokens stay in Cloudflare secrets.

## Extensions

Extra MCP tools, HTTP routes, and importers belong in an overlay module named in config under `extensions`. Core loads that module from a generated bundle. The built-in importer is `POST /v1/import` and `npm run import:jsonl`. Both write through `commit`. [docs/extensions.md](docs/extensions.md) has a toy JSONL example.

```bash
curl -s http://127.0.0.1:8787/v1/import \
  -H "authorization: Bearer test-token-not-a-secret" \
  -H "content-type: application/json" \
  -d '{"client_txn_id":"local-events","events":[{"id":"e1","type":"note","summary":"opened the work","actor":"ada"}]}'
```

## Tests

```bash
npm test          # Workers (Miniflare) and Node
npm run test:workers
npm run test:node
npm run typecheck
npm run scan      # fail if a secret-shaped string is committed
```

Workers tests run inside the Workers runtime via `@cloudflare/vitest-plugin` (Miniflare) and cover:

- one `get_context` and one `commit`, including read-your-writes through FTS5
- idempotent `client_txn_id`
- a stale `expect` returning the current value and applying nothing
- an extension that adds one HTTP route and one MCP tool, both writing through `commit`
- generic JSONL import: original timestamps, supersede links, and a replay that does not duplicate rows
- projects: existing-project rule, `expect` on content, history, last activity
- the import envelope, the daily write cap, and collector capture health
- rows read per request at 1,000 events against the same request on an empty store, with a full-scan control row
- restart behavior: deployed config wins over stored values, and an old search index is rebuilt

Node tests cover config validation, the example overlay, event normalization, and the secret scan.

## Layout

```
core/                 Worker, workspace Durable Object, commit, search, MCP
core/deck/            placeholder deck module
core/ranker/          lexical FTS5 ranker
extensions/bundle.ts  generated list of overlay modules (empty by default)
config/               schema, defaults, loader
docs/extensions.md    how to add tools, routes, and an importer
examples/minimal/     fake overlay
scripts/deploy        validate, bundle extensions, and render; --apply deploys
scripts/import-jsonl.ts
tests/                Miniflare tests
```

## Later phases

Not in this revision, on purpose:

- Hybrid retrieval, embeddings, and rerank. `retrieval.ranker: hybrid` is accepted and warned on; reads stay lexical. `get_context` reports `rerank_applied: false`.
- A swappable deck plugin loader. `deck.append` of kind `note` works. `deck.module` other than `deck-placeholder` fails validation.
- Workers AI, Vectorize, R2 export, read rate limits, and memory consolidation.
- A private overlay repository. `examples/minimal` is the stand-in, with no real account and no tokens.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
