import { hasScope, parseScopes } from "./auth";
import { commit } from "./commit";
import { Db } from "./db";
import { randomToken, sha256Hex } from "./hash";
import { buildImportCommits } from "./import/jsonl";
import { brief, changes, describe, getContext, getRecords, listEvents, listIssues, listProjects, searchArtifacts } from "./query";
import type { Actor, CommitResult } from "./types";
import { AGENT_KINDS } from "./types";

/** A cap below one full commit (100 changes) would reject every large commit forever. */
function readCap(value: unknown): number | null | "invalid" {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value)) return "invalid";
  if (value === 0 || value >= 100) return value;
  return "invalid";
}

export class Store {
  readonly db: Db;

  constructor(storage: DurableObjectStorage, env: Cloudflare.Env) {
    this.db = new Db(storage, env);
  }

  migrate(): void {
    this.db.migrate();
  }

  noteWorkspace(name: string): void {
    this.db.noteWorkspace(name);
  }

  async ensureBootstrap(token: string): Promise<void> {
    await this.db.ensureBootstrap(token);
  }

  async actorFromToken(token: string): Promise<Actor | null> {
    return this.db.actorByHash(await sha256Hex(token));
  }

  commit(actor: Actor, input: unknown) {
    return commit(this.db, actor, input);
  }

  getContext(actor: Actor, input: Record<string, unknown>) {
    return getContext(this.db, actor, input);
  }

  getRecords(actor: Actor, input: { ids?: unknown; fields?: unknown; history?: unknown }) {
    return getRecords(this.db, actor, input);
  }

  changes(actor: Actor, input: { since?: number; limit?: number; entities?: string[] }) {
    return changes(this.db, actor, input);
  }

  listEvents(
    actor: Actor,
    input: { since?: string; actor?: string; type?: string; project?: string; unsuperseded?: boolean; limit?: number; cursor?: string },
  ) {
    return listEvents(this.db, actor, input);
  }

  describe(actor: Actor) {
    return describe(this.db, actor);
  }

  listIssues(actor: Actor, input: Record<string, unknown>) {
    return listIssues(this.db, actor, input);
  }

  listProjects(actor: Actor, input: Record<string, unknown>) {
    return listProjects(this.db, actor, input);
  }

  brief(actor: Actor, input: Record<string, unknown>) {
    return brief(this.db, actor, input);
  }

  searchArtifacts(actor: Actor, input: Record<string, unknown>) {
    return searchArtifacts(this.db, actor, input);
  }

  /** Split generic rows into idempotent commits. A repeated client_txn_id replays. */
  importRecords(actor: Actor, input: { events?: unknown[]; artifacts?: unknown[]; client_txn_id?: string }) {
    if (!hasScope(actor, "write:activity") && !hasScope(actor, "admin")) {
      return { ok: false as const, error: "forbidden" as const, version: this.db.version() };
    }
    const built = buildImportCommits({
      events: input.events,
      artifacts: input.artifacts,
      client_txn_id: input.client_txn_id,
      defaultActor: actor.name,
    });
    if (!built.ok) return { ...built, version: this.db.version() };
    const commits: CommitResult[] = [];
    for (const item of built.commits) commits.push(this.commit(actor, item));
    const failed = commits.find((item) => !item.ok);
    if (failed && !failed.ok) return failed;
    return {
      ok: true as const,
      version: this.db.version(),
      skipped: built.skipped,
      commits: commits.filter((item) => item.ok),
    };
  }

  async issueToken(actor: Actor, name: unknown, scopes: unknown, kind: unknown = "agent", dailyCap: unknown = undefined) {
    if (!hasScope(actor, "admin")) {
      return { ok: false as const, error: "forbidden" as const, version: this.db.version() };
    }
    if (typeof name !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)) {
      return { ok: false as const, error: "validation" as const, version: this.db.version(), problems: [{ message: "name must be a short identifier" }] };
    }
    const parsed = parseScopes(scopes);
    if (!parsed) {
      return { ok: false as const, error: "validation" as const, version: this.db.version(), problems: [{ message: "scopes must be a non-empty list of known scopes" }] };
    }
    if (typeof kind !== "string" || !(AGENT_KINDS as readonly string[]).includes(kind)) {
      return { ok: false as const, error: "validation" as const, version: this.db.version(), problems: [{ message: `kind must be one of ${AGENT_KINDS.join(", ")}` }] };
    }
    const cap = readCap(dailyCap);
    if (cap === "invalid") {
      return { ok: false as const, error: "validation" as const, version: this.db.version(), problems: [{ message: "daily_cap must be 0 (no cap) or an integer of at least 100" }] };
    }
    const token = randomToken();
    const created = await this.db.insertAgent(name, token, parsed, kind, cap);
    return { ok: true as const, agent_id: created.id, name, kind, scopes: parsed, daily_cap: cap ?? this.db.defaultDailyCap(), token };
  }

  /** Admin: change an agent's daily cap. null returns it to the hub default. */
  setDailyCap(actor: Actor, agent: unknown, dailyCap: unknown) {
    if (!hasScope(actor, "admin")) {
      return { ok: false as const, error: "forbidden" as const, version: this.db.version() };
    }
    if (typeof agent !== "string" || !agent) {
      return { ok: false as const, error: "validation" as const, version: this.db.version(), problems: [{ message: "agent is required" }] };
    }
    const cap = readCap(dailyCap);
    if (cap === "invalid") {
      return { ok: false as const, error: "validation" as const, version: this.db.version(), problems: [{ message: "daily_cap must be null, 0 (no cap), or an integer of at least 100" }] };
    }
    if (!this.db.setDailyCap(agent, cap)) {
      return { ok: false as const, error: "validation" as const, version: this.db.version(), problems: [{ message: "agent not found" }] };
    }
    return { ok: true as const, agent, daily_cap: cap ?? this.db.defaultDailyCap() };
  }

  revokeToken(actor: Actor, agentId: unknown) {
    if (!hasScope(actor, "admin")) {
      return { ok: false as const, error: "forbidden" as const, version: this.db.version() };
    }
    if (typeof agentId !== "string" || !agentId) {
      return { ok: false as const, error: "validation" as const, version: this.db.version(), problems: [{ message: "agent_id is required" }] };
    }
    const revoked = this.db.revokeAgent(agentId);
    if (!revoked) {
      return { ok: false as const, error: "validation" as const, version: this.db.version(), problems: [{ message: "agent not found" }] };
    }
    return { ok: true as const, agent_id: agentId, revoked: true };
  }
}
