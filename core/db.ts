import { sha256Hex } from "./hash";
import { hasCjk, indexText } from "./ranker/lexical";
import type { Actor, Quota } from "./types";
import { SCHEMA_VERSION } from "./types";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    scopes TEXT NOT NULL,
    revoked_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS issues (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    assignee TEXT,
    labels TEXT NOT NULL DEFAULT '[]',
    parent_id TEXT,
    project TEXT,
    due TEXT,
    created_by TEXT NOT NULL,
    version INTEGER NOT NULL,
    field_versions TEXT NOT NULL,
    field_writers TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    state TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL,
    imported INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL,
    version INTEGER NOT NULL,
    field_versions TEXT NOT NULL,
    field_writers TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_activity_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS issue_comments (
    id TEXT PRIMARY KEY,
    issue_id TEXT NOT NULL,
    author TEXT NOT NULL,
    body TEXT NOT NULL,
    sync_id INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS issue_links (
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    type TEXT NOT NULL,
    sync_id INTEGER NOT NULL,
    PRIMARY KEY (from_id, to_id, type)
  )`,
  `CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    owner TEXT,
    project TEXT,
    kind TEXT NOT NULL,
    subject TEXT,
    content TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    source_ref TEXT,
    confidence REAL,
    status TEXT NOT NULL,
    supersedes_id TEXT,
    expires_at TEXT,
    created_by TEXT NOT NULL,
    version INTEGER NOT NULL,
    field_versions TEXT NOT NULL,
    field_writers TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    source_id TEXT UNIQUE,
    ts TEXT NOT NULL,
    actor TEXT NOT NULL,
    type TEXT NOT NULL,
    summary TEXT NOT NULL,
    status TEXT,
    project TEXT,
    refs TEXT NOT NULL,
    issue_id TEXT,
    issue_key TEXT,
    supersedes_source TEXT,
    supersedes_id TEXT,
    details TEXT,
    sync_id INTEGER NOT NULL,
    created_by TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    source_id TEXT UNIQUE,
    path TEXT NOT NULL,
    host TEXT,
    producer TEXT NOT NULL,
    project TEXT,
    ts TEXT NOT NULL,
    kind TEXT,
    note TEXT,
    details TEXT,
    sync_id INTEGER NOT NULL,
    created_by TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS decks (
    id TEXT PRIMARY KEY,
    conversation_ref TEXT,
    owner TEXT,
    state TEXT NOT NULL DEFAULT '{}',
    version INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS deck_entries (
    id TEXT PRIMARY KEY,
    deck_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    author TEXT NOT NULL,
    version INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS changes (
    sync_id INTEGER PRIMARY KEY,
    commit_id TEXT NOT NULL,
    entity TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    field TEXT,
    op TEXT NOT NULL,
    value TEXT,
    agent_id TEXT NOT NULL,
    at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS commits (
    commit_id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    client_txn_id TEXT NOT NULL,
    first_sync_id INTEGER NOT NULL,
    last_sync_id INTEGER NOT NULL,
    on_behalf_of TEXT,
    result TEXT NOT NULL,
    UNIQUE (agent_id, client_txn_id)
  )`,
  `CREATE TABLE IF NOT EXISTS search_docs (
    doc_id TEXT PRIMARY KEY,
    entity TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    chunk_no INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    text TEXT NOT NULL,
    sync_id INTEGER NOT NULL
  )`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
    doc_id UNINDEXED,
    entity UNINDEXED,
    entity_id UNINDEXED,
    title,
    text
  )`,
  // Part-of-name and wildcard search over artifacts. Trigram rows share the artifact's rowid.
  `CREATE VIRTUAL TABLE IF NOT EXISTS artifact_trgm USING fts5(
    path,
    note,
    project,
    producer,
    host,
    tokenize = 'trigram'
  )`,
  `CREATE INDEX IF NOT EXISTS events_ts ON events(ts)`,
  `CREATE INDEX IF NOT EXISTS events_actor_ts ON events(actor, ts)`,
  `CREATE INDEX IF NOT EXISTS events_type ON events(type)`,
  `CREATE INDEX IF NOT EXISTS events_supersedes ON events(supersedes_id)`,
  `CREATE INDEX IF NOT EXISTS changes_entity ON changes(entity, entity_id)`,
  `CREATE INDEX IF NOT EXISTS memories_scope ON memories(scope, status)`,
  `CREATE INDEX IF NOT EXISTS issues_status ON issues(status)`,
  // Every read and write path below is an indexed lookup. A full scan here is paid
  // on every request, and on Cloudflare's free plan rows read are capped per day.
  `CREATE INDEX IF NOT EXISTS events_supersedes_source ON events(supersedes_source) WHERE supersedes_source IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS issues_version ON issues(version)`,
  `CREATE INDEX IF NOT EXISTS memories_version ON memories(version)`,
  `CREATE INDEX IF NOT EXISTS issue_comments_issue ON issue_comments(issue_id, sync_id)`,
  `CREATE INDEX IF NOT EXISTS issue_links_to ON issue_links(to_id)`,
  `CREATE INDEX IF NOT EXISTS deck_entries_deck ON deck_entries(deck_id, ordinal)`,
  `CREATE INDEX IF NOT EXISTS issues_project ON issues(project, status)`,
  `CREATE INDEX IF NOT EXISTS issues_assignee ON issues(assignee, status)`,
  `CREATE INDEX IF NOT EXISTS projects_activity ON projects(last_activity_at)`,
  `CREATE INDEX IF NOT EXISTS events_type_ts ON events(type, ts)`,
  // Listing events by project walks the newest events until a page is full. Without this
  // index a project with fewer events than a page walked the whole log.
  `CREATE INDEX IF NOT EXISTS events_project_ts ON events(project, ts, sync_id)`,
  // One row per actor named on an event: when anyone last reported on it, and when it last
  // reported itself. Kept at write time so a status read never scans the event log.
  `CREATE TABLE IF NOT EXISTS actor_activity (
    actor TEXT PRIMARY KEY,
    last_seen_at TEXT NOT NULL,
    last_own_at TEXT
  )`,
];

/** Added after their tables, so they run after ensureColumn. */
const LATE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS events_own ON events(actor, project, ts) WHERE own = 1`,
];

export type SqlRow = Record<string, SqlStorageValue>;

/** Tables whose creates are carried whole in the change log. */
export type SnapshotTable = "issues" | "issue_comments" | "memories" | "events" | "artifacts" | "deck_entries" | "projects";
const JSON_COLUMNS = new Set(["refs", "details", "labels", "tags", "field_versions", "field_writers", "payload"]);

export class Db {
  constructor(
    readonly storage: DurableObjectStorage,
    readonly env: Cloudflare.Env,
  ) {}

  migrate(): void {
    for (const statement of SCHEMA) this.storage.sql.exec(statement);
    this.ensureColumn("artifacts", "details", "TEXT");
    this.ensureColumn("issues", "author", "TEXT");
    this.ensureColumn("issues", "imported", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("issue_comments", "created_at", "TEXT");
    this.ensureColumn("issue_comments", "created_by", "TEXT");
    this.ensureColumn("issue_comments", "imported", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("agents", "daily_cap", "INTEGER");
    this.ensureColumn("agents", "usage_day", "TEXT");
    this.ensureColumn("agents", "usage_count", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("agents", "last_write_at", "TEXT");
    this.ensureColumn("events", "own", "INTEGER");
    for (const statement of LATE_INDEXES) this.storage.sql.exec(statement);
    this.insertMeta("schema_version", String(SCHEMA_VERSION));
    this.insertMeta("last_sync_id", "0");
    this.insertMeta("index_version", "0");
    this.insertMeta("issue_seq", "0");
    const current = Number(this.meta("schema_version") ?? "0");
    if (current < SCHEMA_VERSION) this.setMeta("schema_version", String(SCHEMA_VERSION));
    // Deployed config is the source of truth on every start, so a changed status list
    // or prefix takes effect instead of being shadowed by the value stored at first boot.
    this.syncMeta("issue_prefix", this.env.DUREE_ISSUE_PREFIX, "HUB");
    this.syncMeta("statuses", this.env.DUREE_STATUSES, "todo,in_progress,in_review,done,canceled");
    this.syncMeta("require_project", this.env.DUREE_REQUIRE_PROJECT, "0");
    // New keys start at the configured number. Raising only: lowering it would hand out keys
    // that already exist, and keys imported below it keep their numbers.
    const start = Number(this.env.DUREE_ISSUE_START ?? "1");
    if (Number.isInteger(start) && start > 1) this.bumpIssueSeq(start - 1);
    this.linkSearchRowids();
    this.linkArtifactTrigrams();
    this.indexCjkOnce();
    this.backfillActorActivity();
  }

  /**
   * An event is the actor's own report when the writing token is not a collector and either
   * is that actor or is an admin (imports carry the original author). Events written before
   * this column existed are marked once, and the per-actor table is built from them once.
   */
  private backfillActorActivity(): void {
    if (this.meta("actor_activity") === "1") return;
    this.storage.sql.exec(
      `UPDATE events SET own = CASE WHEN EXISTS (
         SELECT 1 FROM agents a WHERE a.id = events.created_by AND a.kind != 'collector'
           AND (a.name = events.actor OR a.kind = 'admin' OR a.scopes LIKE '%"admin"%')
       ) THEN 1 ELSE 0 END
       WHERE own IS NULL`,
    );
    this.storage.sql.exec(
      `INSERT OR REPLACE INTO actor_activity(actor, last_seen_at, last_own_at)
       SELECT actor, max(ts), max(CASE WHEN own = 1 THEN ts END) FROM events GROUP BY actor`,
    );
    this.setMeta("actor_activity", "1");
  }

  /** Record that `actor` was reported on at `ts`, by itself when `own`. Older times never move it back. */
  noteActorActivity(actor: string, ts: string, own: boolean): void {
    this.storage.sql.exec(
      `INSERT INTO actor_activity(actor, last_seen_at, last_own_at) VALUES (?, ?, ?)
       ON CONFLICT(actor) DO UPDATE SET
         last_seen_at = MAX(last_seen_at, excluded.last_seen_at),
         last_own_at = CASE
           WHEN excluded.last_own_at IS NULL THEN last_own_at
           WHEN last_own_at IS NULL OR excluded.last_own_at > last_own_at THEN excluded.last_own_at
           ELSE last_own_at END`,
      actor,
      ts,
      own ? ts : null,
    );
  }

  private syncMeta(key: string, configured: string | undefined, fallback: string): void {
    const value = configured?.trim();
    if (value) {
      if (this.meta(key) !== value) this.setMeta(key, value);
    } else if (!this.meta(key)) {
      this.setMeta(key, fallback);
    }
  }

  /**
   * search_fts rows share their rowid with search_docs so a document is removed by rowid.
   * FTS5 cannot index doc_id, so deleting by doc_id read the whole index on every write.
   * Databases written before this rule are rebuilt once.
   */
  private linkSearchRowids(): void {
    if (this.meta("search_rowids") === "1") return;
    this.storage.sql.exec("DELETE FROM search_fts");
    this.storage.sql.exec(
      `INSERT INTO search_fts(rowid, doc_id, entity, entity_id, title, text)
       SELECT rowid, doc_id, entity, entity_id, title, text FROM search_docs`,
    );
    this.setMeta("search_rowids", "1");
  }

  /**
   * Documents written before indexText() existed are re-indexed once. Only documents that
   * contain Chinese, Japanese or Korean change, so only those are rewritten.
   */
  private indexCjkOnce(): void {
    if (this.meta("search_cjk") === "1") return;
    const rows = this.exec<{ rid: number; doc_id: string; entity: string; entity_id: string; title: string; text: string }>(
      "SELECT rowid AS rid, doc_id, entity, entity_id, title, text FROM search_docs",
    );
    for (const row of rows) {
      if (!hasCjk(row.title) && !hasCjk(row.text)) continue;
      this.storage.sql.exec("DELETE FROM search_fts WHERE rowid = ?", row.rid);
      this.storage.sql.exec(
        "INSERT INTO search_fts(rowid, doc_id, entity, entity_id, title, text) VALUES (?, ?, ?, ?, ?, ?)",
        row.rid, row.doc_id, row.entity, row.entity_id, indexText(row.title), indexText(row.text),
      );
    }
    this.setMeta("search_cjk", "1");
  }

  /** Artifacts written before the trigram index existed are added to it once. */
  private linkArtifactTrigrams(): void {
    if (this.meta("artifact_trigrams") === "1") return;
    this.storage.sql.exec("DELETE FROM artifact_trgm");
    this.storage.sql.exec(
      `INSERT INTO artifact_trgm(rowid, path, note, project, producer, host)
       SELECT rowid, path, COALESCE(note, ''), COALESCE(project, ''), producer, COALESCE(host, '') FROM artifacts`,
    );
    this.setMeta("artifact_trigrams", "1");
  }

  indexArtifactTrigrams(rowid: number, row: { path: string; note: string | null; project: string | null; producer: string; host: string | null }): void {
    this.storage.sql.exec(
      "INSERT INTO artifact_trgm(rowid, path, note, project, producer, host) VALUES (?, ?, ?, ?, ?, ?)",
      rowid, row.path, row.note ?? "", row.project ?? "", row.producer, row.host ?? "",
    );
  }

  noteWorkspace(name: string): void {
    if (!this.meta("workspace")) this.setMeta("workspace", name);
  }

  exec<T>(query: string, ...bindings: SqlStorageValue[]): T[] {
    return this.storage.sql.exec<SqlRow>(query, ...bindings).toArray() as T[];
  }


  tx<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }

  meta(key: string): string | null {
    const rows = this.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key);
    return rows[0]?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.storage.sql.exec(
      "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  /** Additive column for databases created before the column existed. */
  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.exec<{ name: string }>(`PRAGMA table_info(${table})`);
    if (columns.some((item) => item.name === column)) return;
    this.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  private insertMeta(key: string, value: string): void {
    this.storage.sql.exec("INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)", key, value);
  }

  version(): number {
    return Number(this.meta("last_sync_id") ?? "0");
  }

  statuses(): string[] {
    return (this.meta("statuses") ?? "todo").split(",").filter(Boolean);
  }

  issuePrefix(): string {
    return this.meta("issue_prefix") ?? "HUB";
  }

  workspaceName(): string {
    return this.meta("workspace") ?? this.env.DUREE_WORKSPACE ?? "main";
  }

  /** Allocate `count` ids and return them in order. */
  allocIds(prefix: string, count: number): string[] {
    if (count <= 0) return [];
    const key = `seq:${prefix}`;
    const start = Number(this.meta(key) ?? "0");
    const ids: string[] = [];
    for (let i = 1; i <= count; i++) ids.push(`${prefix}_${(start + i).toString(36)}`);
    this.setMeta(key, String(start + count));
    return ids;
  }

  nextId(prefix: string): string {
    return this.allocIds(prefix, 1)[0]!;
  }

  allocSync(count: number): { first: number; last: number } {
    const current = this.version();
    const first = current + 1;
    const last = current + count;
    this.setMeta("last_sync_id", String(last));
    return { first, last };
  }

  /** The lexical index is written in the same transaction as the record, so it is never behind. */
  indexVersion(): number {
    return this.version();
  }

  requireProject(): boolean {
    return this.meta("require_project") === "1";
  }

  defaultDailyCap(): number {
    const value = Number(this.env.DUREE_DAILY_CAP ?? "2000");
    return Number.isInteger(value) && value >= 0 ? value : 2000;
  }

  captureStaleHours(): number {
    const value = Number(this.env.DUREE_CAPTURE_STALE_HOURS ?? "3");
    return Number.isFinite(value) && value > 0 ? value : 3;
  }

  /** Raise the issue counter so the next created key follows an imported one. */
  bumpIssueSeq(number: number): void {
    const current = Number(this.meta("issue_seq") ?? "0");
    if (number > current) this.setMeta("issue_seq", String(number));
  }

  /** The key the next issue.create will get, without taking it. */
  peekIssueKey(): string {
    return `${this.issuePrefix()}-${Number(this.meta("issue_seq") ?? "0") + 1}`;
  }

  nextIssueKey(): string {
    const next = Number(this.meta("issue_seq") ?? "0") + 1;
    this.setMeta("issue_seq", String(next));
    return `${this.issuePrefix()}-${next}`;
  }

  actorByHash(hash: string): Actor | null {
    const rows = this.exec<{ id: string; name: string; kind: string; scopes: string; revoked_at: string | null }>(
      "SELECT id, name, kind, scopes, revoked_at FROM agents WHERE token_hash = ?",
      hash,
    );
    const row = rows[0];
    if (!row || row.revoked_at) return null;
    return { id: row.id, name: row.name, kind: row.kind, scopes: JSON.parse(row.scopes) as string[] };
  }

  /** Today's usage against the agent's cap. Days are UTC, like the platform's own daily limits. */
  quota(agentId: string, now = new Date()): Quota {
    const day = now.toISOString().slice(0, 10);
    const row = this.exec<{ daily_cap: number | null; usage_day: string | null; usage_count: number }>(
      "SELECT daily_cap, usage_day, usage_count FROM agents WHERE id = ?",
      agentId,
    )[0];
    const cap = row?.daily_cap ?? this.defaultDailyCap();
    const used = row && row.usage_day === day ? row.usage_count : 0;
    const reset = new Date(`${day}T00:00:00.000Z`);
    reset.setUTCDate(reset.getUTCDate() + 1);
    return { day, used, cap, resets_at: reset.toISOString() };
  }

  /**
   * Count `changes` written changes against today's cap and stamp the agent's last write.
   * Returns the quota when the commit would exceed the cap; then nothing is counted.
   */
  chargeQuota(agentId: string, changes: number, now = new Date()): Quota | null {
    const quota = this.quota(agentId, now);
    if (quota.cap > 0 && quota.used + changes > quota.cap) return quota;
    this.storage.sql.exec(
      "UPDATE agents SET usage_day = ?, usage_count = ?, last_write_at = ? WHERE id = ?",
      quota.day,
      quota.used + changes,
      now.toISOString(),
      agentId,
    );
    return null;
  }

  setDailyCap(idOrName: string, cap: number | null): boolean {
    const row = this.exec<{ id: string }>(
      "SELECT id FROM agents WHERE (id = ? OR name = ?) AND revoked_at IS NULL",
      idOrName,
      idOrName,
    )[0];
    if (!row) return false;
    this.storage.sql.exec("UPDATE agents SET daily_cap = ? WHERE id = ?", cap, row.id);
    return true;
  }

  /** Last write of each live collector. Silence past the threshold is reported, not hidden. */
  captureHealth(now = new Date()): Array<{ agent: string; last_write_at: string | null; stale: boolean }> {
    const limit = this.captureStaleHours() * 3_600_000;
    return this.exec<{ name: string; last_write_at: string | null }>(
      "SELECT name, last_write_at FROM agents WHERE kind = 'collector' AND revoked_at IS NULL ORDER BY name",
    ).map((row) => ({
      agent: row.name,
      last_write_at: row.last_write_at,
      stale: !row.last_write_at || now.getTime() - Date.parse(row.last_write_at) > limit,
    }));
  }

  async ensureBootstrap(token: string): Promise<void> {
    const hash = await sha256Hex(token);
    const existing = this.exec<{ id: string }>("SELECT id FROM agents WHERE token_hash = ?", hash);
    if (existing.length > 0) return;
    const id = this.nextId("agent");
    const now = new Date().toISOString();
    this.storage.sql.exec(
      `INSERT INTO agents(id, name, kind, token_hash, scopes, revoked_at, created_at)
       VALUES (?, 'admin', 'admin', ?, ?, NULL, ?)`,
      id,
      hash,
      JSON.stringify(["admin"]),
      now,
    );
  }

  async insertAgent(
    name: string,
    token: string,
    scopes: string[],
    kind = "agent",
    dailyCap: number | null = null,
  ): Promise<{ id: string }> {
    const hash = await sha256Hex(token);
    const id = this.nextId("agent");
    this.storage.sql.exec(
      `INSERT INTO agents(id, name, kind, token_hash, scopes, revoked_at, created_at, daily_cap)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
      id,
      name,
      kind,
      hash,
      JSON.stringify(scopes),
      new Date().toISOString(),
      dailyCap,
    );
    return { id };
  }

  revokeAgent(idOrName: string): boolean {
    const rows = this.exec<{ id: string }>(
      "SELECT id FROM agents WHERE id = ? OR name = ?",
      idOrName,
      idOrName,
    );
    const row = rows[0];
    if (!row) return false;
    this.storage.sql.exec(
      "UPDATE agents SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
      new Date().toISOString(),
      row.id,
    );
    return true;
  }

  agentName(id: string): string {
    const rows = this.exec<{ name: string }>("SELECT name FROM agents WHERE id = ?", id);
    return rows[0]?.name ?? id;
  }

  /**
   * The stored row, every column, read back after a create. A create's change row carries it, so
   * the change log alone can rebuild the record, and a column added later is carried without
   * touching any writer. One primary-key read. JSON columns are nested rather than re-encoded;
   * a value that does not parse is kept as stored.
   */
  snapshot(table: SnapshotTable, id: string): Record<string, unknown> {
    const row = this.exec<SqlRow>(`SELECT * FROM ${table} WHERE id = ?`, id)[0];
    if (!row) throw new Error(`snapshot: no ${table} row ${id}`);
    const out: Record<string, unknown> = {};
    for (const [column, value] of Object.entries(row)) {
      if (JSON_COLUMNS.has(column) && typeof value === "string") {
        try {
          out[column] = JSON.parse(value);
          continue;
        } catch {
          // kept as stored below
        }
      }
      out[column] = value;
    }
    return out;
  }

  writeChange(entry: {
    sync_id: number;
    commit_id: string;
    entity: string;
    entity_id: string;
    field: string | null;
    op: string;
    value: string | null;
    agent_id: string;
    at: string;
  }): void {
    this.storage.sql.exec(
      `INSERT INTO changes(sync_id, commit_id, entity, entity_id, field, op, value, agent_id, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      entry.sync_id,
      entry.commit_id,
      entry.entity,
      entry.entity_id,
      entry.field,
      entry.op,
      entry.value,
      entry.agent_id,
      entry.at,
    );
  }

  indexDoc(
    doc: { entity: string; entity_id: string; title: string; text: string; sync_id: number },
    replace = true,
  ): void {
    const docId = `${doc.entity}:${doc.entity_id}`;
    const title = doc.title.slice(0, 500);
    const text = doc.text.slice(0, 8_000);
    if (replace) this.removeDoc(doc.entity, doc.entity_id);
    const inserted = this.exec<{ rid: number }>(
      `INSERT INTO search_docs(doc_id, entity, entity_id, chunk_no, title, text, sync_id)
       VALUES (?, ?, ?, 0, ?, ?, ?) RETURNING rowid AS rid`,
      docId,
      doc.entity,
      doc.entity_id,
      title,
      text,
      doc.sync_id,
    )[0]!;
    this.storage.sql.exec(
      `INSERT INTO search_fts(rowid, doc_id, entity, entity_id, title, text) VALUES (?, ?, ?, ?, ?, ?)`,
      inserted.rid,
      docId,
      doc.entity,
      doc.entity_id,
      indexText(title),
      indexText(text),
    );
  }

  removeDoc(entity: string, entityId: string): void {
    const docId = `${entity}:${entityId}`;
    const row = this.exec<{ rid: number }>("SELECT rowid AS rid FROM search_docs WHERE doc_id = ?", docId)[0];
    if (!row) return;
    this.storage.sql.exec("DELETE FROM search_fts WHERE rowid = ?", row.rid);
    this.storage.sql.exec("DELETE FROM search_docs WHERE rowid = ?", row.rid);
  }

  /** Multi-row insert. Durable Object SQLite allows 100 bound parameters per statement. */
  insertRows(table: string, columns: string[], rows: SqlStorageValue[][]): void {
    const group = `(${columns.map(() => "?").join(",")})`;
    const width = Math.max(1, Math.floor(90 / columns.length));
    for (let offset = 0; offset < rows.length; offset += width) {
      const slice = rows.slice(offset, offset + width);
      const sql = `INSERT INTO ${table} (${columns.join(",")}) VALUES ${slice.map(() => group).join(",")}`;
      this.storage.sql.exec(sql, ...slice.flat());
    }
  }

  /**
   * Link a new event to the one it supersedes, and link earlier events that named this
   * one before it arrived (imports can deliver a correction before its original).
   * Both are indexed lookups; nothing here reads the whole events table.
   */
  linkSupersedes(id: string, sourceId: string, supersedesSource: string | null): void {
    if (supersedesSource) {
      const target =
        this.exec<{ id: string }>("SELECT id FROM events WHERE source_id = ?", supersedesSource)[0] ??
        this.exec<{ id: string }>("SELECT id FROM events WHERE id = ?", supersedesSource)[0];
      if (target) this.storage.sql.exec("UPDATE events SET supersedes_id = ? WHERE id = ?", target.id, id);
    }
    // One equality per key: SQLite uses the partial index for `=` but scans the table for `IN (...)`.
    for (const key of sourceId === id ? [id] : [sourceId, id]) {
      this.storage.sql.exec(
        "UPDATE events SET supersedes_id = ? WHERE supersedes_source = ? AND supersedes_id IS NULL AND id != ?",
        id,
        key,
        id,
      );
    }
  }

  findProject(idOrName: string): ProjectRow | null {
    return (
      this.exec<ProjectRow>("SELECT * FROM projects WHERE id = ?", idOrName)[0] ??
      this.exec<ProjectRow>("SELECT * FROM projects WHERE name = ?", idOrName)[0] ??
      null
    );
  }

  /** Move a project's last-activity time forward. Older timestamps (imports) never move it back. */
  touchProject(idOrName: string | null, at: string): void {
    if (!idOrName) return;
    this.storage.sql.exec(
      "UPDATE projects SET last_activity_at = ? WHERE (id = ? OR name = ?) AND last_activity_at < ?",
      at,
      idOrName,
      idOrName,
      at,
    );
  }

  replayedCommit(agentId: string, clientTxnId: string): string | null {
    const rows = this.exec<{ result: string }>(
      "SELECT result FROM commits WHERE agent_id = ? AND client_txn_id = ?",
      agentId,
      clientTxnId,
    );
    return rows[0]?.result ?? null;
  }

  saveCommit(row: {
    commit_id: string;
    agent_id: string;
    client_txn_id: string;
    first_sync_id: number;
    last_sync_id: number;
    on_behalf_of: string | null;
    result: string;
  }): void {
    this.storage.sql.exec(
      `INSERT INTO commits(commit_id, agent_id, client_txn_id, first_sync_id, last_sync_id, on_behalf_of, result)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      row.commit_id,
      row.agent_id,
      row.client_txn_id,
      row.first_sync_id,
      row.last_sync_id,
      row.on_behalf_of,
      row.result,
    );
  }
}

export interface ProjectRow {
  id: string;
  name: string;
  state: string;
  description: string;
  content: string;
  author: string;
  imported: number;
  created_by: string;
  version: number;
  field_versions: string;
  field_writers: string;
  created_at: string;
  updated_at: string;
  last_activity_at: string;
}

export function parseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function snippet(text: string, max = 240): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1)}…`;
}
