import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { request, workspaceName } from "./helpers";

function commit(name: string, client_txn_id: string, changes: unknown[], token?: string) {
  return request(name, "/v1/commit", { body: { client_txn_id, changes }, token });
}

async function mint(name: string, body: Record<string, unknown>) {
  const made = await request(name, "/admin/tokens", { body });
  expect(made.status, JSON.stringify(made.data)).toBe(200);
  return made.data as { token: string; agent_id: string };
}

describe("import envelope", () => {
  it("keeps the original author, time, and key for an admin, and refuses everyone else", async () => {
    const name = workspaceName();
    const writer = await mint(name, { name: "writer", scopes: ["write:issues"] });
    const refused = await commit(name, "x", [
      { op: "issue.create", title: "claimed", import: { author: "someone", at: "2026-01-02T03:04:05Z" } },
    ], writer.token);
    expect(refused.status).toBe(403);
    expect(refused.data.problems[0].message).toContain("import needs the admin scope");

    const imported = await commit(name, "imp", [
      { op: "project.create", name: "Legacy", import: { author: "lin", at: "2025-12-01T00:00:00Z", updated_at: "2026-01-05T00:00:00Z" } },
      { op: "issue.create", title: "old work", project: "Legacy", status: "done", import: { author: "lin", at: "2026-01-02T03:04:05Z", key: "HUB-41" } },
    ]);
    expect(imported.data.ok).toBe(true);
    const issueId = imported.data.applied[1].id as string;
    const commented = await commit(name, "cmt", [
      { op: "issue.comment", id: "HUB-41", body: "from the old tracker", import: { author: "kai", at: "2026-01-03T00:00:00Z" } },
      { op: "issue.comment", id: "HUB-41", body: "written today" },
    ]);
    expect(commented.data.ok).toBe(true);

    const got = await request(name, "/v1/get", { body: { ids: ["HUB-41", "Legacy"] } });
    const [issue, project] = got.data.records;
    expect(issue.id).toBe(issueId);
    expect(issue.key).toBe("HUB-41");
    expect(issue.author).toBe("lin");
    expect(issue.imported).toBe(true);
    expect(issue.created_at).toBe("2026-01-02T03:04:05.000Z");
    const comments = [...issue.comments].reverse();
    expect(comments[0]).toMatchObject({ author: "kai", created_at: "2026-01-03T00:00:00.000Z", imported: true });
    expect(comments[1]).toMatchObject({ author: "admin", imported: false });
    expect(Date.parse(comments[1].created_at)).toBeGreaterThan(Date.parse("2026-11-01T00:00:00Z"));
    expect(project).toMatchObject({ author: "lin", imported: true, created_at: "2025-12-01T00:00:00.000Z" });

    const next = await commit(name, "live", [{ op: "issue.create", title: "new work", project: "Legacy" }]);
    const live = await request(name, "/v1/get", { body: { ids: [next.data.applied[0].id] } });
    expect(live.data.records[0].key).toBe("HUB-42");
    expect(live.data.records[0].author).toBe("admin");

    const duplicate = await commit(name, "dup", [{ op: "issue.create", title: "again", import: { author: "lin", at: "2026-01-02T00:00:00Z", key: "HUB-41" } }]);
    expect(duplicate.data.problems[0].message).toContain("already exists");
    const foreign = await commit(name, "foreign", [{ op: "issue.create", title: "other", import: { author: "lin", at: "2026-01-02T00:00:00Z", key: "XYZ-1" } }]);
    expect(foreign.data.problems[0].message).toContain("must look like HUB-");
  });
});

describe("daily write cap", () => {
  it("rejects a commit past the cap without writing, replays free, and lifts when the admin changes the cap", async () => {
    const name = workspaceName();
    const capped = await mint(name, { name: "capped", scopes: ["write:activity"], daily_cap: 100 });
    const hundred = Array.from({ length: 100 }, (_, k) => ({ op: "event.append", type: "note", summary: `entry ${k}` }));
    const first = await commit(name, "first", hundred, capped.token);
    expect(first.data.ok).toBe(true);

    const over = await commit(name, "over", [{ op: "event.append", type: "note", summary: "one more" }], capped.token);
    expect(over.status).toBe(429);
    expect(over.data.error).toBe("quota");
    expect(over.data.quota).toMatchObject({ used: 100, cap: 100 });
    expect(over.data.quota.resets_at).toMatch(/T00:00:00\.000Z$/);
    expect(over.data.version).toBe(first.data.version);

    const replay = await commit(name, "first", hundred, capped.token);
    expect(replay.data.ok).toBe(true);
    expect(replay.data.replayed).toBe(true);

    const described = await request(name, "/v1/describe", { token: capped.token });
    expect(described.data.quota).toMatchObject({ used: 100, cap: 100 });

    const tooLow = await request(name, "/admin/agents/cap", { body: { agent: "capped", daily_cap: 50 } });
    expect(tooLow.status).toBe(400);
    const lifted = await request(name, "/admin/agents/cap", { body: { agent: "capped", daily_cap: 0 } });
    expect(lifted.data.ok).toBe(true);
    const after = await commit(name, "over", [{ op: "event.append", type: "note", summary: "one more" }], capped.token);
    expect(after.data.ok).toBe(true);
  });
});

describe("capture health", () => {
  it("reports each collector's last write and marks a silent one stale", async () => {
    const name = workspaceName();
    const collector = await mint(name, { name: "collector-a", scopes: ["write:activity"], kind: "collector" });
    const bad = await request(name, "/admin/tokens", { body: { name: "x", scopes: ["read"], kind: "robot" } });
    expect(bad.status).toBe(400);

    const before = await request(name, "/v1/get_context", { body: {} });
    expect(before.data.capture).toEqual([{ agent: "collector-a", last_write_at: null, stale: true }]);

    const wrote = await commit(name, "c1", [{ op: "event.append", type: "output", summary: "builder shipped the map", actor: "builder" }], collector.token);
    expect(wrote.data.ok).toBe(true);
    const after = await request(name, "/v1/get_context", { body: {} });
    expect(after.data.capture[0].stale).toBe(false);
    expect(after.data.capture[0].last_write_at).toBeTruthy();
    const event = await request(name, "/v1/get", { body: { ids: [wrote.data.applied[0].id] } });
    expect(event.data.records[0]).toMatchObject({ actor: "builder", created_by: collector.agent_id });

    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(name));
    await runInDurableObject(stub, (_instance: unknown, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE agents SET last_write_at = ? WHERE name = 'collector-a'", new Date(Date.now() - 10 * 3_600_000).toISOString());
    });
    const silent = await request(name, "/v1/get_context", { body: {} });
    expect(silent.data.capture[0].stale).toBe(true);
  });
});

describe("supersede links", () => {
  it("links a correction that arrives before or after its original", async () => {
    const name = workspaceName();
    const late = await commit(name, "late", [{ op: "event.append", id: "fix-1", type: "correction", summary: "fixed", supersedes: "orig-1" }]);
    const original = await commit(name, "orig", [{ op: "event.append", id: "orig-1", type: "note", summary: "first take" }]);
    const after = await commit(name, "after", [{ op: "event.append", id: "fix-2", type: "correction", summary: "fixed again", supersedes: "fix-1" }]);
    expect(late.data.ok && original.data.ok && after.data.ok).toBe(true);
    const got = await request(name, "/v1/get", { body: { ids: ["fix-1", "fix-2"] } });
    expect(got.data.records[0].supersedes_id).toBe(original.data.applied[0].id);
    expect(got.data.records[1].supersedes_id).toBe(late.data.applied[0].id);
    const page = await request(name, "/v1/events", { body: { unsuperseded: true } });
    expect(page.data.events.map((event: { source_id: string }) => event.source_id)).toEqual(["fix-2"]);
  });
});

describe("config on restart", () => {
  it("takes the deployed status list over the one stored at first boot", async () => {
    const name = workspaceName();
    await request(name, "/v1/describe");
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(name));
    await runInDurableObject(stub, (_instance: unknown, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE meta SET value = 'old,list' WHERE key = 'statuses'");
    });
    await evictDurableObject(stub);
    const described = await request(name, "/v1/describe");
    expect(described.data.statuses).toEqual(env.DUREE_STATUSES.split(","));
  });

  it("rebuilds a search index whose rowids predate the rowid link", async () => {
    const name = workspaceName();
    const made = await commit(name, "z", [{ op: "issue.create", title: "zebra crossing" }]);
    const id = made.data.applied[0].id as string;
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(name));
    await runInDurableObject(stub, (_instance: unknown, state: DurableObjectState) => {
      state.storage.sql.exec("DELETE FROM meta WHERE key = 'search_rowids'");
      state.storage.sql.exec("DELETE FROM search_fts");
      state.storage.sql.exec(
        `INSERT INTO search_fts(rowid, doc_id, entity, entity_id, title, text)
         SELECT rowid + 1000, doc_id, entity, entity_id, title, text FROM search_docs`,
      );
    });
    await evictDurableObject(stub);
    const renamed = await commit(name, "y", [{ op: "issue.set", id, field: "title", value: "yak shaving" }]);
    expect(renamed.data.ok).toBe(true);
    const old = await request(name, "/v1/get_context", { body: { query: "zebra" } });
    expect(old.data.issues).toHaveLength(0);
    const fresh = await request(name, "/v1/get_context", { body: { query: "yak" } });
    expect(fresh.data.issues.map((issue: { id: string }) => issue.id)).toEqual([id]);
  });
});
