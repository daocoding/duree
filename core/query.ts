import { hasScope } from "./auth";
import { searchLexical } from "./ranker/lexical";
import { Db, parseJson, snippet, type ProjectRow } from "./db";
import type { Actor } from "./types";
import { AGENT_KINDS, LINK_TYPES, PROJECT_FIELDS, PROJECT_STATES, SCOPES } from "./types";

const OPS = [
  "project.create",
  "project.set",
  "issue.create",
  "issue.set",
  "issue.comment",
  "issue.link",
  "memory.add",
  "memory.supersede",
  "memory.archive",
  "event.append",
  "artifact.add",
  "deck.append",
];

const TOOLS = [
  "get_context",
  "commit",
  "get",
  "changes",
  "describe",
  "list_events",
  "list_issues",
  "list_projects",
  "brief",
  "search_artifacts",
  "issue_token",
  "revoke_token",
  "set_daily_cap",
];

type Kind = "issue" | "memory" | "event" | "deck" | "artifact" | "project";

function denied(actor: Actor) {
  return !hasScope(actor, "read");
}

function clamp(value: unknown, fallback: number): number {
  const number = typeof value === "number" ? value : fallback;
  if (!Number.isFinite(number)) return fallback;
  return Math.max(1, Math.min(50, Math.floor(number)));
}

export function describe(db: Db, actor: Actor) {
  const counts = {
    projects: count(db, "projects"),
    issues: count(db, "issues"),
    memories: count(db, "memories"),
    events: count(db, "events"),
    artifacts: count(db, "artifacts"),
    changes: count(db, "changes"),
  };
  return {
    ok: true,
    schema_version: Number(db.meta("schema_version") ?? "1"),
    agent_id: actor.id,
    agent_name: actor.name,
    agent_kind: actor.kind ?? "agent",
    agent_kinds: AGENT_KINDS,
    quota: db.quota(actor.id),
    version: db.version(),
    index_version: db.indexVersion(),
    workspace: db.workspaceName(),
    issue_prefix: db.issuePrefix(),
    next_issue_key: db.peekIssueKey(),
    statuses: db.statuses(),
    require_project: db.requireProject(),
    project_states: PROJECT_STATES,
    project_fields: PROJECT_FIELDS,
    link_types: LINK_TYPES,
    scopes: SCOPES,
    ops: OPS,
    tools: TOOLS,
    ranker: "lexical",
    counts,
  };
}

const COUNTABLE = new Set(["projects", "issues", "memories", "events", "artifacts", "changes"]);

/**
 * Rows are never deleted from these tables (issues and memories change status instead),
 * so the highest rowid is the row count. count(*) would read every row on each call.
 * A test compares the two, so a future delete path fails loudly instead of miscounting.
 */
function count(db: Db, table: string): number {
  if (!COUNTABLE.has(table)) throw new Error(`unknown table ${table}`);
  const rows = db.exec<{ n: number }>(`SELECT COALESCE(max(rowid), 0) AS n FROM ${table}`);
  return rows[0]?.n ?? 0;
}

export function changes(db: Db, actor: Actor, input: { since?: number; limit?: number; entities?: string[] }) {
  if (denied(actor)) return { ok: false as const, error: "forbidden" as const, version: db.version() };
  const since = typeof input.since === "number" ? input.since : 0;
  const limit = Math.max(1, Math.min(500, input.limit ?? 100));
  const entities = input.entities?.filter((entity) => typeof entity === "string") ?? [];
  const filter = entities.length > 0 ? ` AND c.entity IN (${entities.map(() => "?").join(",")})` : "";
  const rows = db.exec<{
    sync_id: number;
    commit_id: string;
    entity: string;
    entity_id: string;
    field: string | null;
    op: string;
    value: string | null;
    agent_id: string;
    at: string;
  }>(
    `SELECT c.sync_id, c.commit_id, c.entity, c.entity_id, c.field, c.op, c.value, c.agent_id, c.at
     FROM changes c
     LEFT JOIN memories m ON c.entity = 'memory' AND m.id = c.entity_id
     WHERE c.sync_id > ?
       AND (c.entity != 'memory' OR m.id IS NULL OR m.scope != 'private' OR m.owner = ?)
       ${filter}
     ORDER BY c.sync_id ASC
     LIMIT ?`,
    since,
    actor.id,
    ...entities,
    limit + 1,
  );
  const truncated = rows.length > limit;
  return {
    ok: true as const,
    version: db.version(),
    since,
    truncated,
    changes: rows.slice(0, limit).map((row) => ({
      sync_id: row.sync_id,
      commit_id: row.commit_id,
      entity: row.entity,
      id: row.entity_id,
      field: row.field,
      op: row.op,
      value: row.value ? parseJson(row.value, row.value) : null,
      agent_id: row.agent_id,
      at: row.at,
    })),
  };
}

export function getRecords(db: Db, actor: Actor, input: { ids?: unknown; fields?: unknown; history?: unknown }) {
  if (denied(actor)) return { ok: false as const, error: "forbidden" as const, version: db.version() };
  if (!Array.isArray(input.ids) || input.ids.length === 0) {
    return { ok: false as const, error: "validation" as const, version: db.version(), problems: [{ message: "ids is required" }] };
  }
  const records = [];
  const missing: string[] = [];
  for (const raw of input.ids.slice(0, 50)) {
    if (typeof raw !== "string") continue;
    const record = loadAny(db, actor, raw);
    if (record) {
      if (input.history === true) record.history = history(db, String(record.entity), String(record.id));
      records.push(record);
    } else missing.push(raw);
  }
  return { ok: true as const, version: db.version(), records, missing };
}

/** Every value a record's fields have held, newest first, from the change log. */
function history(db: Db, entity: string, id: string) {
  const names = new Map<string, string>();
  const name = (agentId: string) => {
    if (!names.has(agentId)) names.set(agentId, db.agentName(agentId));
    return names.get(agentId)!;
  };
  return db
    .exec<{ sync_id: number; field: string | null; op: string; value: string | null; agent_id: string; at: string }>(
      "SELECT sync_id, field, op, value, agent_id, at FROM changes WHERE entity = ? AND entity_id = ? ORDER BY sync_id DESC LIMIT 50",
      entity,
      id,
    )
    .map((row) => ({
      sync_id: row.sync_id,
      field: row.field,
      op: row.op,
      value: row.value ? parseJson(row.value, row.value) : null,
      by: name(row.agent_id),
      at: row.at,
    }));
}

function loadAny(db: Db, actor: Actor, id: string): Record<string, unknown> | null {
  const issue = db.exec<Record<string, SqlStorageValue>>(
    "SELECT * FROM issues WHERE id = ? OR key = ?",
    id,
    id,
  )[0];
  if (issue && issue.deleted !== 1) return presentIssue(db, issue);

  const memory = db.exec<Record<string, SqlStorageValue>>("SELECT * FROM memories WHERE id = ?", id)[0];
  if (memory) {
    if (memory.scope === "private" && memory.owner !== actor.id) return null;
    return presentMemory(memory);
  }

  const event = db.exec<Record<string, SqlStorageValue>>(
    "SELECT * FROM events WHERE id = ? OR source_id = ?",
    id,
    id,
  )[0];
  if (event) return presentEvent(event);

  const artifact = db.exec<Record<string, SqlStorageValue>>(
    "SELECT * FROM artifacts WHERE id = ? OR source_id = ?",
    id,
    id,
  )[0];
  if (artifact) return presentArtifact(artifact);

  const deck = db.exec<Record<string, SqlStorageValue>>("SELECT * FROM deck_entries WHERE id = ?", id)[0];
  if (deck) {
    return {
      entity: "deck",
      id: deck.id,
      deck_id: deck.deck_id,
      kind: deck.kind,
      payload: parseJson(String(deck.payload), {}),
      ordinal: deck.ordinal,
      author: deck.author,
      version: deck.version,
    };
  }
  const project = db.findProject(id);
  if (project) return presentProject(db, project);
  return null;
}

function presentProject(db: Db, project: ProjectRow): Record<string, unknown> {
  const issues = Object.fromEntries(
    db
      .exec<{ status: string; n: number }>(
        "SELECT status, count(*) AS n FROM issues WHERE project = ? AND deleted = 0 GROUP BY status",
        project.id,
      )
      .map((row) => [row.status, row.n]),
  );
  return {
    entity: "project",
    id: project.id,
    name: project.name,
    state: project.state,
    description: project.description,
    content: project.content,
    author: project.author,
    imported: project.imported === 1,
    created_at: project.created_at,
    updated_at: project.updated_at,
    last_activity_at: project.last_activity_at,
    issues,
    version: project.version,
    field_versions: parseJson(project.field_versions, {}),
  };
}

function compactProject(project: Record<string, SqlStorageValue> | ProjectRow) {
  return {
    id: project.id,
    name: project.name,
    state: project.state,
    description: project.description,
    last_activity_at: project.last_activity_at,
    version: project.version,
  };
}

/** Issues store a project id. Rows written before projects existed may hold a bare name. */
function projectName(db: Db, value: SqlStorageValue): string | null {
  if (typeof value !== "string" || !value) return null;
  return db.findProject(value)?.name ?? value;
}

function presentIssue(db: Db, issue: Record<string, SqlStorageValue>) {
  const comments = db
    .exec<{ id: string; author: string; body: string; sync_id: number; created_at: string | null; imported: number }>(
      `SELECT id, author, body, sync_id, created_at, imported FROM issue_comments
       WHERE issue_id = ? ORDER BY sync_id DESC LIMIT 20`,
      String(issue.id),
    )
    .map((comment) => ({ ...comment, imported: comment.imported === 1 }));
  return {
    entity: "issue",
    id: issue.id,
    key: issue.key,
    title: issue.title,
    description: issue.description,
    status: issue.status,
    priority: issue.priority,
    assignee: issue.assignee,
    labels: parseJson(String(issue.labels), []),
    parent_id: issue.parent_id,
    project: projectName(db, issue.project),
    project_id: issue.project,
    due: issue.due,
    author: issue.author ?? db.agentName(String(issue.created_by)),
    imported: issue.imported === 1,
    created_at: issue.created_at,
    updated_at: issue.updated_at,
    created_by: issue.created_by,
    version: issue.version,
    field_versions: parseJson(String(issue.field_versions), {}),
    deleted: issue.deleted === 1,
    comments,
  };
}

function presentMemory(memory: Record<string, SqlStorageValue>) {
  return {
    entity: "memory",
    id: memory.id,
    scope: memory.scope,
    owner: memory.owner,
    project: memory.project,
    kind: memory.kind,
    subject: memory.subject,
    content: memory.content,
    tags: parseJson(String(memory.tags), []),
    source_ref: memory.source_ref,
    confidence: memory.confidence,
    status: memory.status,
    supersedes_id: memory.supersedes_id,
    created_by: memory.created_by,
    version: memory.version,
    field_versions: parseJson(String(memory.field_versions), {}),
  };
}

export function presentEvent(event: Record<string, SqlStorageValue>) {
  return {
    entity: "event",
    id: event.id,
    source_id: event.source_id,
    ts: event.ts,
    actor: event.actor,
    type: event.type,
    summary: event.summary,
    status: event.status,
    project: event.project,
    refs: parseJson(String(event.refs ?? "[]"), []),
    issue_id: event.issue_id,
    issue_key: event.issue_key,
    supersedes_id: event.supersedes_id,
    supersedes_source: event.supersedes_source,
    details: event.details ? parseJson(String(event.details), {}) : null,
    sync_id: event.sync_id,
    created_by: event.created_by,
  };
}

export function presentArtifact(artifact: Record<string, SqlStorageValue>) {
  return {
    entity: "artifact",
    id: artifact.id,
    source_id: artifact.source_id,
    path: artifact.path,
    host: artifact.host,
    producer: artifact.producer,
    project: artifact.project,
    ts: artifact.ts,
    kind: artifact.kind,
    note: artifact.note,
    details: artifact.details ? parseJson(String(artifact.details), {}) : null,
    sync_id: artifact.sync_id,
    created_by: artifact.created_by,
  };
}

export function getContext(db: Db, actor: Actor, input: Record<string, unknown>) {
  if (denied(actor)) return { ok: false as const, error: "forbidden" as const, version: db.version() };
  const query = typeof input.query === "string" ? input.query : "";
  const kinds = normalizeKinds(input.kinds);
  if (!kinds) {
    return { ok: false as const, error: "validation" as const, version: db.version(), problems: [{ message: "unknown kind" }] };
  }
  const limitInput = input.limit && typeof input.limit === "object" ? (input.limit as Record<string, unknown>) : {};
  const limits: Record<Kind, number> = {
    issue: clamp(limitInput.issue, 8),
    memory: clamp(limitInput.memory, 12),
    deck: clamp(limitInput.deck, 10),
    event: clamp(limitInput.event, 10),
    artifact: clamp(limitInput.artifact, 8),
    project: clamp(limitInput.project, 20),
  };
  const statusFilter = readStatusFilter(input.filters);
  if (statusFilter === "invalid") {
    return {
      ok: false as const,
      error: "validation" as const,
      version: db.version(),
      problems: [{ message: "filters currently accepts only issue.status" }],
    };
  }

  const version = db.version();
  const taskId = typeof input.task_id === "string" ? input.task_id : undefined;
  const pinned = taskId ? loadPinned(db, taskId) : null;
  const buckets: Record<Kind, Array<Record<string, unknown>>> = {
    issue: [],
    memory: [],
    event: [],
    deck: [],
    artifact: [],
    project: [],
  };

  if (query.trim()) {
    const hits = searchLexical(db, query, 80);
    for (const hit of hits) {
      const kind = hit.entity as Kind;
      if (!kinds.has(kind) || buckets[kind].length >= limits[kind]) continue;
      const record = hitToRecord(db, actor, kind, hit.entity_id, hit.score, statusFilter);
      if (record) buckets[kind].push(record);
    }
  } else {
    if (kinds.has("issue")) buckets.issue = recentIssues(db, limits.issue, statusFilter);
    if (kinds.has("memory")) buckets.memory = recentMemories(db, actor, limits.memory);
    if (kinds.has("event")) buckets.event = recentEvents(db, limits.event);
    if (kinds.has("artifact")) buckets.artifact = recentArtifacts(db, limits.artifact);
    if (kinds.has("project")) buckets.project = activeProjects(db, limits.project);
  }

  const deckId = typeof input.deck_id === "string" ? input.deck_id : undefined;
  if (deckId && (kinds.has("deck") || input.kinds === undefined)) {
    buckets.deck = recentDeck(db, deckId, limits.deck);
  }

  let changesSince: ReturnType<typeof changes>["changes"] = [];
  let truncated = false;
  if (typeof input.since === "number") {
    const feed = changes(db, actor, { since: input.since, limit: 100 });
    if (feed.ok) {
      changesSince = feed.changes;
      truncated = feed.truncated;
    }
  }

  return {
    ok: true as const,
    version,
    index_version: db.indexVersion(),
    ranker: "lexical",
    rerank_applied: false,
    pinned: pinned ? { issue: pinned } : null,
    projects: buckets.project,
    capture: db.captureHealth(),
    issues: buckets.issue,
    memories: buckets.memory,
    events: buckets.event,
    deck: buckets.deck,
    artifacts: buckets.artifact,
    changes_since: changesSince,
    truncated,
  };
}

function normalizeKinds(value: unknown): Set<Kind> | null {
  const all: Kind[] = ["issue", "memory", "event", "deck", "artifact", "project"];
  if (value === undefined) return new Set(["issue", "memory", "event", "project"]);
  if (!Array.isArray(value)) return null;
  const kinds = new Set<Kind>();
  for (const item of value) {
    if (!all.includes(item as Kind)) return null;
    kinds.add(item as Kind);
  }
  return kinds;
}

function readStatusFilter(filters: unknown): string[] | null | "invalid" {
  if (filters === undefined) return null;
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) return "invalid";
  const record = filters as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) return null;
  if (keys.some((key) => key !== "issue.status")) return "invalid";
  const value = record["issue.status"];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return "invalid";
  return value as string[];
}

function loadPinned(db: Db, taskId: string) {
  const rows = db.exec<Record<string, SqlStorageValue>>(
    "SELECT * FROM issues WHERE (id = ? OR key = ?) AND deleted = 0",
    taskId,
    taskId,
  );
  const issue = rows[0];
  if (!issue) return null;
  return {
    id: issue.id,
    key: issue.key,
    title: issue.title,
    status: issue.status,
    version: issue.version,
    field_versions: parseJson(String(issue.field_versions), {}),
  };
}

function hitToRecord(
  db: Db,
  actor: Actor,
  kind: Kind,
  id: string,
  score: number,
  statusFilter: string[] | null,
): Record<string, unknown> | null {
  if (kind === "issue") {
    const issue = db.exec<Record<string, SqlStorageValue>>("SELECT * FROM issues WHERE id = ? AND deleted = 0", id)[0];
    if (!issue) return null;
    if (statusFilter && !statusFilter.includes(String(issue.status))) return null;
    return {
      id: issue.id,
      key: issue.key,
      title: issue.title,
      status: issue.status,
      project: projectName(db, issue.project),
      score,
      snippet: snippet(`${issue.title} ${issue.description}`),
      version: issue.version,
    };
  }
  if (kind === "memory") {
    const memory = db.exec<Record<string, SqlStorageValue>>(
      "SELECT * FROM memories WHERE id = ? AND status = 'current'",
      id,
    )[0];
    if (!memory) return null;
    if (memory.scope === "private" && memory.owner !== actor.id) return null;
    return {
      id: memory.id,
      kind: memory.kind,
      scope: memory.scope,
      content: memory.content,
      score,
      snippet: snippet(String(memory.content)),
      version: memory.version,
    };
  }
  if (kind === "event") {
    const event = db.exec<Record<string, SqlStorageValue>>("SELECT * FROM events WHERE id = ?", id)[0];
    if (!event) return null;
    return { ...presentEvent(event), score, snippet: snippet(String(event.summary)) };
  }
  if (kind === "project") {
    const project = db.exec<ProjectRow>("SELECT * FROM projects WHERE id = ?", id)[0];
    if (!project) return null;
    return { ...compactProject(project), score, snippet: snippet(`${project.description} ${project.content}`) };
  }
  if (kind === "artifact") {
    const artifact = db.exec<Record<string, SqlStorageValue>>("SELECT * FROM artifacts WHERE id = ?", id)[0];
    if (!artifact) return null;
    return { ...presentArtifact(artifact), score, snippet: snippet(`${artifact.path} ${artifact.note ?? ""}`) };
  }
  const entry = db.exec<Record<string, SqlStorageValue>>("SELECT * FROM deck_entries WHERE id = ?", id)[0];
  if (!entry) return null;
  const payload = parseJson<Record<string, unknown>>(String(entry.payload), {});
  return {
    id: entry.id,
    deck_id: entry.deck_id,
    kind: entry.kind,
    payload,
    score,
    snippet: snippet(typeof payload.text === "string" ? payload.text : ""),
    version: entry.version,
  };
}

function recentIssues(db: Db, limit: number, statusFilter: string[] | null) {
  const rows = db.exec<Record<string, SqlStorageValue>>(
    "SELECT * FROM issues WHERE deleted = 0 ORDER BY version DESC LIMIT 80",
  );
  const out = [];
  for (const issue of rows) {
    if (statusFilter && !statusFilter.includes(String(issue.status))) continue;
    out.push({
      id: issue.id,
      key: issue.key,
      title: issue.title,
      status: issue.status,
      project: projectName(db, issue.project),
      snippet: snippet(`${issue.title} ${issue.description}`),
      version: issue.version,
    });
    if (out.length >= limit) break;
  }
  return out;
}

function recentMemories(db: Db, actor: Actor, limit: number) {
  const rows = db.exec<Record<string, SqlStorageValue>>(
    `SELECT * FROM memories
     WHERE status = 'current' AND (scope != 'private' OR owner = ?)
     ORDER BY version DESC LIMIT ?`,
    actor.id,
    limit,
  );
  return rows.map((memory) => ({
    id: memory.id,
    kind: memory.kind,
    scope: memory.scope,
    content: memory.content,
    snippet: snippet(String(memory.content)),
    version: memory.version,
  }));
}

/** Rows are inserted in sync id order and never deleted, so rowid order is sync id order without an index. */
function recentEvents(db: Db, limit: number) {
  return db
    .exec<Record<string, SqlStorageValue>>("SELECT * FROM events ORDER BY rowid DESC LIMIT ?", limit)
    .map((event) => ({ ...presentEvent(event), snippet: snippet(String(event.summary)) }));
}

function activeProjects(db: Db, limit: number) {
  return db
    .exec<ProjectRow>(
      "SELECT * FROM projects WHERE state NOT IN ('completed', 'canceled') ORDER BY last_activity_at DESC LIMIT ?",
      limit,
    )
    .map(compactProject);
}

const EVENT_PAGE_MAX = 200;
/** Most rows one event listing reads when filters are checked row by row. */
const EVENT_WALK_MAX = 1_000;

/** Opaque page cursor: URL-safe base64 of a small JSON object. */
function encodeCursor(value: Record<string, unknown>): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeCursor(cursor: string): Record<string, unknown> | null {
  try {
    const padded = cursor.replaceAll("-", "+").replaceAll("_", "/");
    const pad = padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
    const binary = atob(padded + pad);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Opaque cursor for `ORDER BY ts DESC, sync_id DESC`. sync_id makes the order total. */
export function encodeEventCursor(ts: string, syncId: number): string {
  return encodeCursor({ ts, sync_id: syncId });
}

export function decodeEventCursor(cursor: string): { ts: string; sync_id: number } | null {
  const parsed = decodeCursor(cursor);
  if (!parsed || typeof parsed.ts !== "string" || typeof parsed.sync_id !== "number" || !Number.isInteger(parsed.sync_id)) return null;
  return { ts: parsed.ts, sync_id: parsed.sync_id };
}

function invalid(db: Db, message: string) {
  return { ok: false as const, error: "validation" as const, version: db.version(), problems: [{ message }] };
}

function pageLimit(value: unknown, fallback: number): number {
  return Math.max(1, Math.min(200, Math.floor(typeof value === "number" && Number.isFinite(value) ? value : fallback)));
}

/**
 * Issues, newest change first, filtered by status, assignee, and project. `assignee: "me"` is
 * the caller; `assignee: null` is unassigned. An unknown status or project is an error, not an
 * empty page, so a typo cannot read as "nothing to do".
 */
export function listIssues(
  db: Db,
  actor: Actor,
  input: { status?: unknown; assignee?: unknown; project?: unknown; limit?: unknown; cursor?: unknown },
) {
  if (denied(actor)) return { ok: false as const, error: "forbidden" as const, version: db.version() };
  const where = ["deleted = 0"];
  const binds: SqlStorageValue[] = [];
  if (input.status !== undefined) {
    const known = db.statuses();
    if (!Array.isArray(input.status) || input.status.length === 0 || input.status.some((item) => typeof item !== "string")) {
      return invalid(db, "status must be a non-empty list of statuses");
    }
    const unknown = (input.status as string[]).filter((item) => !known.includes(item));
    if (unknown.length) return invalid(db, `unknown status ${unknown.join(", ")}; statuses are ${known.join(", ")}`);
    where.push(`status IN (${input.status.map(() => "?").join(",")})`);
    binds.push(...(input.status as string[]));
  }
  if (input.assignee === null) {
    where.push("assignee IS NULL");
  } else if (input.assignee !== undefined) {
    if (typeof input.assignee !== "string" || !input.assignee.trim()) return invalid(db, "assignee must be a name, \"me\", or null");
    where.push("assignee = ?");
    binds.push(input.assignee === "me" ? actor.name : input.assignee.trim());
  }
  if (input.project !== undefined) {
    if (typeof input.project !== "string" || !input.project.trim()) return invalid(db, "project must be a project name or id");
    const project = db.findProject(input.project.trim());
    if (!project) return invalid(db, `project not found: ${input.project}`);
    where.push("project = ?");
    binds.push(project.id);
  }
  if (input.cursor !== undefined) {
    const cursor = typeof input.cursor === "string" ? decodeCursor(input.cursor) : null;
    if (!cursor || typeof cursor.v !== "number" || typeof cursor.id !== "string") return invalid(db, "cursor is not valid");
    where.push("(version < ? OR (version = ? AND id < ?))");
    binds.push(cursor.v, cursor.v, cursor.id);
  }
  const limit = pageLimit(input.limit, 50);
  const rows = db.exec<Record<string, SqlStorageValue>>(
    `SELECT id, key, title, status, priority, assignee, labels, project, due, updated_at, version
     FROM issues WHERE ${where.join(" AND ")} ORDER BY version DESC, id DESC LIMIT ?`,
    ...binds,
    limit + 1,
  );
  const names = new Map<string, string | null>();
  const name = (value: SqlStorageValue) => {
    const key = String(value ?? "");
    if (!names.has(key)) names.set(key, projectName(db, value));
    return names.get(key)!;
  };
  const page = rows.slice(0, limit).map((issue) => ({
    id: issue.id,
    key: issue.key,
    title: issue.title,
    status: issue.status,
    priority: issue.priority,
    assignee: issue.assignee,
    labels: parseJson(String(issue.labels), []),
    project: name(issue.project),
    due: issue.due,
    updated_at: issue.updated_at,
    version: issue.version,
  }));
  const last = page[page.length - 1];
  const next = rows.length > limit && last ? encodeCursor({ v: Number(last.version), id: String(last.id) }) : null;
  return { ok: true as const, version: db.version(), issues: page, next_cursor: next };
}

/** Projects by last activity, newest first, optionally filtered by state. */
export function listProjects(db: Db, actor: Actor, input: { state?: unknown; limit?: unknown; cursor?: unknown }) {
  if (denied(actor)) return { ok: false as const, error: "forbidden" as const, version: db.version() };
  const where: string[] = [];
  const binds: SqlStorageValue[] = [];
  if (input.state !== undefined) {
    if (!Array.isArray(input.state) || input.state.length === 0 || input.state.some((item) => typeof item !== "string")) {
      return invalid(db, "state must be a non-empty list of project states");
    }
    const unknown = (input.state as string[]).filter((item) => !(PROJECT_STATES as readonly string[]).includes(item));
    if (unknown.length) return invalid(db, `unknown project state ${unknown.join(", ")}; states are ${PROJECT_STATES.join(", ")}`);
    where.push(`state IN (${input.state.map(() => "?").join(",")})`);
    binds.push(...(input.state as string[]));
  }
  if (input.cursor !== undefined) {
    const cursor = typeof input.cursor === "string" ? decodeCursor(input.cursor) : null;
    if (!cursor || typeof cursor.at !== "string" || typeof cursor.id !== "string") return invalid(db, "cursor is not valid");
    where.push("(last_activity_at < ? OR (last_activity_at = ? AND id < ?))");
    binds.push(cursor.at, cursor.at, cursor.id);
  }
  const limit = pageLimit(input.limit, 50);
  const rows = db.exec<ProjectRow>(
    `SELECT * FROM projects ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY last_activity_at DESC, id DESC LIMIT ?`,
    ...binds,
    limit + 1,
  );
  const page = rows.slice(0, limit).map(compactProject);
  const last = page[page.length - 1];
  const next = rows.length > limit && last ? encodeCursor({ at: String(last.last_activity_at), id: String(last.id) }) : null;
  return { ok: true as const, version: db.version(), projects: page, next_cursor: next };
}

const HOUR = 3_600_000;

function hoursFrom(input: unknown, fallback: number, max: number): number {
  return typeof input === "number" && Number.isFinite(input) && input > 0 ? Math.min(input, max) : fallback;
}

/**
 * The catch-up read: open blockers, who is active, activity since a time grouped by actor and
 * project, each actor's own last report against the last time anyone reported on them, and
 * collector capture health. "Own" means an event written by the actor's own token (or an admin
 * import), never one a collector wrote on its behalf, so a collector cannot make a silent agent
 * look live. Every read is bounded by a time window and an index.
 */
export function brief(
  db: Db,
  actor: Actor,
  input: { since?: unknown; active_minutes?: unknown; quiet_hours?: unknown; stale_hours?: unknown; blocker_days?: unknown },
  now = new Date(),
) {
  if (denied(actor)) return { ok: false as const, error: "forbidden" as const, version: db.version() };
  let since: string;
  if (input.since === undefined) since = new Date(now.getTime() - 24 * HOUR).toISOString();
  else {
    const parsed = typeof input.since === "string" ? new Date(input.since) : new Date(Number.NaN);
    if (Number.isNaN(parsed.getTime())) return invalid(db, "since must be an ISO time");
    since = parsed.toISOString();
  }
  const activeMinutes = hoursFrom(input.active_minutes, 45, 24 * 60);
  const quietHours = hoursFrom(input.quiet_hours, 6, 24 * 30);
  const staleHours = Math.max(quietHours, hoursFrom(input.stale_hours, 24, 24 * 90));
  const blockerDays = hoursFrom(input.blocker_days, 14, 365);
  const iso = (ms: number) => new Date(ms).toISOString();
  const nowMs = now.getTime();

  // Open blockers: the newest blocker per actor and project, not superseded, with no later
  // event from that actor's own token on the same project.
  const blockerRows = db.exec<Record<string, SqlStorageValue>>(
    "SELECT * FROM events WHERE type = 'blocker' AND ts >= ? ORDER BY ts DESC LIMIT 200",
    iso(nowMs - blockerDays * 24 * HOUR),
  );
  const seenStreams = new Set<string>();
  const blockers = [];
  for (const row of blockerRows) {
    const stream = `${row.actor}\u0000${row.project ?? ""}`;
    if (seenStreams.has(stream)) continue;
    seenStreams.add(stream);
    if (db.exec("SELECT 1 FROM events WHERE supersedes_id = ? LIMIT 1", String(row.id)).length) continue;
    const later = row.project === null
      ? db.exec("SELECT 1 FROM events WHERE own = 1 AND actor = ? AND project IS NULL AND ts > ? LIMIT 1", String(row.actor), String(row.ts))
      : db.exec("SELECT 1 FROM events WHERE own = 1 AND actor = ? AND project = ? AND ts > ? LIMIT 1", String(row.actor), String(row.project), String(row.ts));
    if (later.length) continue;
    blockers.push({ id: row.id, actor: row.actor, project: row.project, summary: row.summary, ts: row.ts, details: row.details ? parseJson(String(row.details), {}) : null });
  }

  // Activity since `since`, newest first, grouped by actor and project.
  const recent = db.exec<{ actor: string; project: string | null; type: string; summary: string; ts: string; own: number | null }>(
    "SELECT actor, project, type, summary, ts, own FROM events WHERE ts >= ? ORDER BY ts DESC LIMIT 2001",
    since,
  );
  const truncated = recent.length > 2000;
  type Stream = { actor: string; project: string | null; entries: number; own_entries: number; last_type: string; last_summary: string; last_ts: string };
  const streams = new Map<string, Stream>();
  for (const row of recent.slice(0, 2000)) {
    const key = `${row.actor}\u0000${row.project ?? ""}`;
    let stream = streams.get(key);
    if (!stream) {
      stream = { actor: row.actor, project: row.project, entries: 0, own_entries: 0, last_type: row.type, last_summary: snippet(row.summary, 200), last_ts: row.ts };
      streams.set(key, stream);
    }
    stream.entries++;
    if (row.own === 1) stream.own_entries++;
  }
  const activeSince = iso(nowMs - activeMinutes * 60_000);
  const active = [...streams.values()].filter(
    (stream) => stream.last_ts >= activeSince && stream.last_type !== "done" && stream.last_type !== "blocker",
  );

  // Each actor's own last report against the last report about it.
  const agents = db
    .exec<{ actor: string; last_seen_at: string; last_own_at: string | null }>(
      "SELECT actor, last_seen_at, last_own_at FROM actor_activity ORDER BY actor",
    )
    .map((row) => {
      const ownHours = row.last_own_at ? (nowMs - Date.parse(row.last_own_at)) / HOUR : null;
      const seenHours = (nowMs - Date.parse(row.last_seen_at)) / HOUR;
      const status = ownHours === null ? "never_reported" : ownHours < quietHours ? "live" : ownHours < staleHours ? "quiet" : "stale";
      return {
        actor: row.actor,
        status,
        last_own_at: row.last_own_at,
        last_seen_at: row.last_seen_at,
        // Others are writing about it while it has not written for itself: its write path may be broken.
        mute: seenHours < quietHours && (ownHours === null || ownHours >= quietHours),
      };
    });

  return {
    ok: true as const,
    version: db.version(),
    now: now.toISOString(),
    since,
    blockers,
    active,
    streams: [...streams.values()],
    truncated,
    agents,
    capture: db.captureHealth(now),
  };
}

/**
 * Artifacts whose path, note, project, producer, or host contains `q` (case-insensitive), or
 * whose path matches `q` as a glob when it holds `*` or `?` (case-sensitive). Both go through
 * the trigram index, which needs three characters in a row to look up; shorter queries are
 * refused rather than served by a table scan.
 */
export function searchArtifacts(db: Db, actor: Actor, input: { q?: unknown; limit?: unknown; cursor?: unknown }) {
  if (denied(actor)) return { ok: false as const, error: "forbidden" as const, version: db.version() };
  const q = typeof input.q === "string" ? input.q.trim() : "";
  const glob = /[*?[]/.test(q);
  const literal = glob ? q.split(/[*?]|\[[^\]]*\]/).reduce((best, part) => Math.max(best, [...part].length), 0) : [...q].length;
  if (literal < 3) return invalid(db, glob ? "a glob needs at least 3 plain characters in a row" : "q needs at least 3 characters");
  const where = [glob ? "t.path GLOB ?" : "artifact_trgm MATCH ?"];
  const binds: SqlStorageValue[] = [glob ? q : `"${q.replaceAll('"', '""')}"`];
  if (input.cursor !== undefined) {
    const cursor = typeof input.cursor === "string" ? decodeCursor(input.cursor) : null;
    if (!cursor || typeof cursor.r !== "number") return invalid(db, "cursor is not valid");
    where.push("t.rowid < ?");
    binds.push(cursor.r);
  }
  const limit = pageLimit(input.limit, 50);
  const rows = db.exec<Record<string, SqlStorageValue>>(
    `SELECT a.*, t.rowid AS trgm_rowid FROM artifact_trgm t JOIN artifacts a ON a.rowid = t.rowid
     WHERE ${where.join(" AND ")} ORDER BY t.rowid DESC LIMIT ?`,
    ...binds,
    limit + 1,
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const next = rows.length > limit && last ? encodeCursor({ r: Number(last.trgm_rowid) }) : null;
  return { ok: true as const, version: db.version(), artifacts: page.map(presentArtifact), next_cursor: next };
}

export function listEvents(
  db: Db,
  actor: Actor,
  input: { since?: string; actor?: string; type?: string; project?: string; unsuperseded?: boolean; limit?: number; cursor?: string },
) {
  if (denied(actor)) return { ok: false as const, error: "forbidden" as const, version: db.version() };
  const since = input.since ?? null;
  const actorName = input.actor ?? null;
  const type = input.type ?? null;
  const project = input.project ?? null;
  const unsuperseded = input.unsuperseded ? 1 : 0;
  const limit = Math.max(1, Math.min(EVENT_PAGE_MAX, input.limit ?? 50));
  let cursorTs: string | null = null;
  let cursorSync: number | null = null;
  if (input.cursor) {
    const decoded = decodeEventCursor(input.cursor);
    if (!decoded) {
      return { ok: false as const, error: "validation" as const, version: db.version(), problems: [{ message: "cursor is not valid" }] };
    }
    cursorTs = decoded.ts;
    cursorSync = decoded.sync_id;
  }
  // One filter drives an index walk, newest first; any other filter is checked on each row the
  // walk reads. The walk reads in chunks (a page, then doubling) and stops after EVENT_WALK_MAX
  // rows, so no combination of filters can read the whole log. When it stops before a page is
  // full, next_cursor resumes where it stopped: keep paging until next_cursor is null.
  const equal = ([["project", project], ["actor", actorName], ["type", type]] as const)
    .filter((pair): pair is readonly ["project" | "actor" | "type", string] => pair[1] !== null);
  const [driver, ...others] = equal;
  const keep: string[] = others.map(([column]) => `${column} = ?`);
  const keepBinds: SqlStorageValue[] = others.map(([, value]) => value);
  if (unsuperseded) keep.push("NOT EXISTS (SELECT 1 FROM events newer WHERE newer.supersedes_id = events.id)");
  const walkMax = keep.length ? EVENT_WALK_MAX : limit + 1;
  const kept: Array<Record<string, SqlStorageValue>> = [];
  let walked = 0;
  let chunk = limit + 1;
  let ended = false;
  let atTs = cursorTs;
  let atSync = cursorSync;
  while (kept.length <= limit && walked < walkMax && !ended) {
    const size = Math.min(chunk, walkMax - walked);
    const where: string[] = [];
    const binds: SqlStorageValue[] = [];
    if (driver) { where.push(`${driver[0]} = ?`); binds.push(driver[1]); }
    if (since !== null) { where.push("ts >= ?"); binds.push(since); }
    if (atTs !== null && atSync !== null) {
      // `ts <= ?` is a plain range any ts index can seek to; the OR only sorts out equal times.
      where.push("ts <= ? AND (ts < ? OR sync_id < ?)");
      binds.push(atTs, atTs, atSync);
    }
    const rows = db.exec<Record<string, SqlStorageValue>>(
      `SELECT *, ${keep.length ? keep.join(" AND ") : "1"} AS keep__ FROM events
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY ts DESC, sync_id DESC
       LIMIT ?`,
      ...keepBinds,
      ...binds,
      size,
    );
    for (const row of rows) {
      walked++;
      atTs = String(row.ts);
      atSync = Number(row.sync_id);
      if (row.keep__) {
        kept.push(row);
        if (kept.length > limit) break;
      }
    }
    if (rows.length < size) ended = true;
    chunk *= 2;
  }
  const page = kept.slice(0, limit).map(({ keep__: _keep, ...row }) => presentEvent(row));
  let resume: { ts: string; sync_id: number } | null = null;
  if (kept.length > limit) resume = { ts: String(kept[limit - 1]!.ts), sync_id: Number(kept[limit - 1]!.sync_id) };
  else if (!ended && atTs !== null && atSync !== null) resume = { ts: atTs, sync_id: atSync };
  const nextCursor = resume ? encodeEventCursor(resume.ts, resume.sync_id) : null;
  return { ok: true as const, version: db.version(), events: page, next_cursor: nextCursor };
}

function recentArtifacts(db: Db, limit: number) {
  return db
    .exec<Record<string, SqlStorageValue>>("SELECT * FROM artifacts ORDER BY rowid DESC LIMIT ?", limit)
    .map((artifact) => presentArtifact(artifact));
}

function recentDeck(db: Db, deckId: string, limit: number) {
  return db
    .exec<Record<string, SqlStorageValue>>(
      "SELECT * FROM deck_entries WHERE deck_id = ? ORDER BY ordinal DESC LIMIT ?",
      deckId,
      limit,
    )
    .map((entry) => ({
      id: entry.id,
      deck_id: entry.deck_id,
      kind: entry.kind,
      payload: parseJson(String(entry.payload), {}),
      version: entry.version,
    }));
}
