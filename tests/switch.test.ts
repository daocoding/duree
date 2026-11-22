import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { countRows, request, TOKEN, workspaceName } from "./helpers";

async function ok(name: string, path: string, body?: unknown, token?: string) {
  const response = await request(name, path, body === undefined ? { token } : { body, token });
  expect(response.status, JSON.stringify(response.data).slice(0, 400)).toBe(200);
  expect(response.data.ok, JSON.stringify(response.data).slice(0, 400)).toBe(true);
  return response.data;
}

async function mint(name: string, body: Record<string, unknown>) {
  const made = await request(name, "/admin/tokens", { body });
  expect(made.status, JSON.stringify(made.data)).toBe(200);
  return made.data as { token: string; agent_id: string };
}

function stubOf(name: string) {
  return env.WORKSPACE.get(env.WORKSPACE.idFromName(name));
}

/** Re-run startup with a changed setting, as a deploy with new config would. */
async function restartWith(name: string, vars: Record<string, string>) {
  await runInDurableObject(stubOf(name), (instance: unknown) => {
    const db = (instance as { store: { db: { env: Cloudflare.Env; migrate(): void } } }).store.db;
    db.env = { ...db.env, ...vars };
    db.migrate();
  });
}

/** MCP replies arrive as one server-sent event; the JSON-RPC message is its data line. */
function mcpResult(text: string): Record<string, any> {
  const line = text.split("\n").find((item) => item.startsWith("data: "));
  if (!line) throw new Error(`no data line in ${text.slice(0, 200)}`);
  return JSON.parse(line.slice(6)).result;
}

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

describe("first issue number", () => {
  it("starts new keys at the configured number, keeps imported keys below it, and never lowers", async () => {
    const name = workspaceName();
    await ok(name, "/v1/describe");
    await restartWith(name, { DUREE_ISSUE_START: "296" });
    const described = await ok(name, "/v1/describe");
    expect(described.next_issue_key).toBe("HUB-296");

    const made = await ok(name, "/v1/commit", { client_txn_id: "a", changes: [{ op: "issue.create", title: "first live" }] });
    const old = await ok(name, "/v1/commit", {
      client_txn_id: "b",
      changes: [{ op: "issue.create", title: "from the old tracker", import: { author: "kai", at: "2026-01-01T00:00:00Z", key: "HUB-41" } }],
    });
    const got = await ok(name, "/v1/get", { ids: [made.applied[0].id, old.applied[0].id] });
    expect(got.records.map((record: { key: string }) => record.key)).toEqual(["HUB-296", "HUB-41"]);
    expect((await ok(name, "/v1/describe")).next_issue_key).toBe("HUB-297");

    // A lower setting later, or a restart without one, does not hand out keys again.
    await restartWith(name, { DUREE_ISSUE_START: "10" });
    expect((await ok(name, "/v1/describe")).next_issue_key).toBe("HUB-297");
    await evictDurableObject(stubOf(name));
    expect((await ok(name, "/v1/describe")).next_issue_key).toBe("HUB-297");
  });
});

describe("list_issues and list_projects", () => {
  async function seed(name: string) {
    await ok(name, "/v1/commit", {
      client_txn_id: "seed",
      changes: [
        { op: "project.create", name: "Atlas" },
        { op: "project.create", name: "Borealis", state: "backlog" },
        { op: "project.create", name: "Cinder", state: "completed" },
        { op: "issue.create", title: "mine one", project: "Atlas", assignee: "admin", status: "todo" },
        { op: "issue.create", title: "mine two", project: "Atlas", assignee: "admin", status: "in_progress" },
        { op: "issue.create", title: "mine three", project: "Borealis", assignee: "admin", status: "done" },
        { op: "issue.create", title: "ada one", project: "Atlas", assignee: "ada", status: "todo" },
        { op: "issue.create", title: "ada two", project: "Borealis", assignee: "ada", status: "in_review" },
        { op: "issue.create", title: "nobody", project: "Borealis", status: "todo" },
      ],
    });
  }
  const titles = (data: Record<string, any>) => (data.issues as Array<{ title: string }>).map((issue) => issue.title).sort();

  it("filters by me, a name, unassigned, status, and project", async () => {
    const name = workspaceName();
    await seed(name);
    expect(titles(await ok(name, "/v1/issues", { assignee: "me" }))).toEqual(["mine one", "mine three", "mine two"]);
    expect(titles(await ok(name, "/v1/issues", { assignee: "me", status: ["todo", "in_progress"] }))).toEqual(["mine one", "mine two"]);
    expect(titles(await ok(name, "/v1/issues", { assignee: "ada" }))).toEqual(["ada one", "ada two"]);
    expect(titles(await ok(name, "/v1/issues", { assignee: null }))).toEqual(["nobody"]);
    const borealis = await ok(name, "/v1/issues", { project: "borealis" });
    expect(titles(borealis)).toEqual(["ada two", "mine three", "nobody"]);
    expect(borealis.issues.every((issue: { project: string }) => issue.project === "Borealis")).toBe(true);
    expect(titles(await ok(name, "/v1/issues", { project: "Atlas", status: ["todo"] }))).toEqual(["ada one", "mine one"]);
  });

  it("refuses an unknown status or project instead of returning an empty page", async () => {
    const name = workspaceName();
    await seed(name);
    const status = await request(name, "/v1/issues", { body: { status: ["open"] } });
    expect(status.status).toBe(400);
    expect(status.data.problems[0].message).toContain("unknown status open");
    const project = await request(name, "/v1/issues", { body: { project: "Atlantis" } });
    expect(project.status).toBe(400);
    expect(project.data.problems[0].message).toContain("project not found");
    const state = await request(name, "/v1/projects", { body: { state: ["active"] } });
    expect(state.status).toBe(400);
  });

  it("pages without gaps or repeats, newest change first", async () => {
    const name = workspaceName();
    await seed(name);
    const first = await ok(name, "/v1/issues", {});
    const all = first.issues.map((issue: { id: string }) => issue.id);
    expect(all).toHaveLength(6);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await ok(name, "/v1/issues", { limit: 4, ...(cursor ? { cursor } : {}) });
      seen.push(...page.issues.map((issue: { id: string }) => issue.id));
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(all);

    // A change moves an issue to the front.
    const oldest = all[all.length - 1];
    await ok(name, "/v1/commit", { client_txn_id: "touch", changes: [{ op: "issue.set", id: oldest, field: "title", value: "touched" }] });
    expect((await ok(name, "/v1/issues", { limit: 1 })).issues[0].id).toBe(oldest);
  });

  it("lists projects by last activity and state", async () => {
    const name = workspaceName();
    await seed(name);
    await ok(name, "/v1/commit", { client_txn_id: "act", changes: [{ op: "event.append", type: "note", summary: "work", project: "Cinder", ts: "2999-01-01T00:00:00Z" }] });
    const all = await ok(name, "/v1/projects", {});
    expect(all.projects[0].name).toBe("Cinder");
    expect(all.projects).toHaveLength(3);
    const open = await ok(name, "/v1/projects", { state: ["planned", "backlog"] });
    expect(open.projects.map((project: { name: string }) => project.name).sort()).toEqual(["Atlas", "Borealis"]);
    const paged = await ok(name, "/v1/projects", { limit: 2 });
    const rest = await ok(name, "/v1/projects", { limit: 2, cursor: paged.next_cursor });
    expect([...paged.projects, ...rest.projects].map((project: { id: string }) => project.id)).toEqual(all.projects.map((project: { id: string }) => project.id));
    expect(rest.next_cursor).toBeNull();
  });

  it("reads only the matching issues, not the table", async () => {
    const name = workspaceName();
    await ok(name, "/v1/commit", { client_txn_id: "p", changes: [{ op: "project.create", name: "Atlas" }] });
    for (let batch = 0; batch < 3; batch++) {
      await ok(name, "/v1/commit", {
        client_txn_id: `fill-${batch}`,
        changes: Array.from({ length: 100 }, (_, k) => ({
          op: "issue.create", title: `filler ${batch}-${k}`, project: "Atlas",
          assignee: k < 3 ? "admin" : "someone-else", status: k % 2 ? "done" : "todo",
        })),
      });
    }
    const take = await countRows(stubOf(name));
    const mine = await ok(name, "/v1/issues", { assignee: "me", status: ["todo", "done"] });
    const read = take().read;
    expect(mine.issues).toHaveLength(9);
    await runInDurableObject(stubOf(name), (_instance: unknown, state: DurableObjectState) => {
      state.storage.sql.exec("SELECT count(*) FROM issues WHERE title != ''").toArray();
    });
    expect(take().read, "control: the counter must see a scan").toBeGreaterThanOrEqual(300);
    expect(read, `list_issues read ${read} rows for 9 matches among 300`).toBeLessThan(40);
  });
});

describe("brief", () => {
  it("keeps a blocker open until its actor reports again; a collector's report does not count", async () => {
    const name = workspaceName();
    const ada = await mint(name, { name: "ada", scopes: ["write:activity"] });
    const collector = await mint(name, { name: "watcher", scopes: ["write:activity"], kind: "collector" });

    await ok(name, "/v1/commit", { client_txn_id: "b1", changes: [{ op: "event.append", type: "blocker", summary: "need a key", project: "P", ts: ago(3) }] }, ada.token);
    await ok(name, "/v1/commit", { client_txn_id: "b2", changes: [{ op: "event.append", type: "blocker", summary: "waiting on review", project: "Q", ts: ago(3) }] }, ada.token);
    let brief = await ok(name, "/v1/brief", {});
    expect(brief.blockers.map((item: { summary: string }) => item.summary).sort()).toEqual(["need a key", "waiting on review"]);

    // A collector reporting on ada's project later does not clear it.
    await ok(name, "/v1/commit", { client_txn_id: "c1", changes: [{ op: "event.append", type: "output", summary: "observed: 4 tool calls", actor: "ada", project: "P", ts: ago(2) }] }, collector.token);
    brief = await ok(name, "/v1/brief", {});
    expect(brief.blockers.map((item: { summary: string }) => item.summary)).toContain("need a key");

    // Ada's own report on P clears P; a correction that supersedes clears Q.
    await ok(name, "/v1/commit", { client_txn_id: "a1", changes: [{ op: "event.append", type: "output", summary: "got the key", project: "P", ts: ago(1) }] }, ada.token);
    const blockerQ = (await ok(name, "/v1/events", { type: "blocker", project: "Q" })).events[0];
    await ok(name, "/v1/commit", { client_txn_id: "a2", changes: [{ op: "event.append", type: "correction", summary: "not blocked after all", supersedes: blockerQ.id, ts: ago(1) }] }, ada.token);
    brief = await ok(name, "/v1/brief", {});
    expect(brief.blockers).toEqual([]);
  });

  it("groups activity, shows who is active, and tells a silent agent from a quiet one", async () => {
    const name = workspaceName();
    const ada = await mint(name, { name: "ada", scopes: ["write:activity"] });
    const cy = await mint(name, { name: "cy", scopes: ["write:activity"] });
    const dee = await mint(name, { name: "dee", scopes: ["write:activity"] });
    const collector = await mint(name, { name: "watcher", scopes: ["write:activity"], kind: "collector" });

    await ok(name, "/v1/commit", { client_txn_id: "1", changes: [
      { op: "event.append", type: "started", summary: "map work", project: "Atlas", ts: ago(0.5) },
      { op: "event.append", type: "output", summary: "map v2", project: "Atlas", ts: ago(0.2) },
    ] }, ada.token);
    await ok(name, "/v1/commit", { client_txn_id: "2", changes: [{ op: "event.append", type: "done", summary: "shipped", project: "Borealis", ts: ago(0.1) }] }, ada.token);
    await ok(name, "/v1/commit", { client_txn_id: "3", changes: [{ op: "event.append", type: "output", summary: "old work", project: "Atlas", ts: ago(10) }] }, cy.token);
    await ok(name, "/v1/commit", { client_txn_id: "4", changes: [{ op: "event.append", type: "output", summary: "older work", ts: ago(30) }] }, dee.token);
    // bo never reports; the collector reports on bo, and on dee, who stopped reporting a day ago.
    await ok(name, "/v1/commit", { client_txn_id: "5", changes: [
      { op: "event.append", type: "output", summary: "observed: 12 tool calls", actor: "bo", project: "Atlas", ts: ago(0.3) },
      { op: "event.append", type: "output", summary: "observed: 3 tool calls", actor: "dee", ts: ago(0.3) },
    ] }, collector.token);

    const brief = await ok(name, "/v1/brief", {});
    const stream = (actor: string, project: string | null) =>
      brief.streams.find((item: { actor: string; project: string | null }) => item.actor === actor && item.project === project);
    expect(stream("ada", "Atlas")).toMatchObject({ entries: 2, own_entries: 2, last_type: "output", last_summary: "map v2" });
    expect(stream("bo", "Atlas")).toMatchObject({ entries: 1, own_entries: 0 });
    expect(stream("cy", "Atlas")).toMatchObject({ entries: 1, own_entries: 1 });
    expect(stream("dee", null)).toMatchObject({ entries: 1, own_entries: 0 }); // the 30-hour-old own entry is outside 24 hours

    const active = brief.active.map((item: { actor: string; project: string | null }) => `${item.actor}/${item.project}`).sort();
    expect(active).toEqual(["ada/Atlas", "bo/Atlas", "dee/null"]); // ada/Borealis ended with done; cy is 10 hours old

    const agent = (actor: string) => brief.agents.find((item: { actor: string }) => item.actor === actor);
    expect(agent("ada")).toMatchObject({ status: "live", mute: false });
    expect(agent("cy")).toMatchObject({ status: "quiet", mute: false });
    expect(agent("dee")).toMatchObject({ status: "stale", mute: true });
    expect(agent("bo")).toMatchObject({ status: "never_reported", mute: true, last_own_at: null });
    expect(brief.capture).toEqual([expect.objectContaining({ agent: "watcher", stale: false })]);

    const bad = await request(name, "/v1/brief", { body: { since: "yesterday-ish" } });
    expect(bad.status).toBe(400);
  });

  it("builds the per-actor table once for a store written before it existed", async () => {
    const name = workspaceName();
    const ada = await mint(name, { name: "ada", scopes: ["write:activity"] });
    await ok(name, "/v1/commit", { client_txn_id: "1", changes: [{ op: "event.append", type: "output", summary: "before", ts: ago(1) }] }, ada.token);
    await runInDurableObject(stubOf(name), (_instance: unknown, state: DurableObjectState) => {
      state.storage.sql.exec("DELETE FROM actor_activity");
      state.storage.sql.exec("UPDATE events SET own = NULL");
      state.storage.sql.exec("DELETE FROM meta WHERE key = 'actor_activity'");
    });
    await evictDurableObject(stubOf(name));
    const brief = await ok(name, "/v1/brief", {});
    expect(brief.agents).toEqual([expect.objectContaining({ actor: "ada", status: "live" })]);
    expect(brief.streams[0]).toMatchObject({ actor: "ada", own_entries: 1 });
  });

  it("reads about the same rows with 1,000 older events as with none", async () => {
    const name = workspaceName();
    const measure = async () => {
      const take = await countRows(stubOf(name));
      await ok(name, "/v1/brief", {});
      return take().read;
    };
    await ok(name, "/v1/commit", { client_txn_id: "now", changes: [
      { op: "event.append", type: "blocker", summary: "stuck", project: "Atlas" },
      { op: "event.append", type: "output", summary: "today", project: "Atlas" },
    ] });
    const before = await measure();
    for (let batch = 0; batch < 10; batch++) {
      await ok(name, "/v1/commit", {
        client_txn_id: `old-${batch}`,
        changes: Array.from({ length: 100 }, (_, k) => ({
          op: "event.append", type: k % 10 ? "output" : "blocker", summary: `old ${batch}-${k}`,
          actor: `agent${k % 7}`, project: "Atlas", ts: ago(24 * 40 + batch),
        })),
      });
    }
    const after = await measure();
    const control = await (async () => {
      const take = await countRows(stubOf(name));
      await runInDurableObject(stubOf(name), (_instance: unknown, state: DurableObjectState) => {
        state.storage.sql.exec("SELECT count(*) FROM events WHERE summary != ''").toArray();
      });
      return take().read;
    })();
    expect(control, "control: the counter must see a scan").toBeGreaterThanOrEqual(1_000);
    expect(after, `brief read ${before} rows before, ${after} after 1,000 older events`).toBeLessThanOrEqual(before + 15);
  });
});

describe("search_artifacts", () => {
  async function seed(name: string) {
    await ok(name, "/v1/commit", { client_txn_id: "arts", changes: [
      { op: "artifact.add", path: "/home/ada/atlas/figures/ch12_3.svg", producer: "ada", host: "laptop", project: "Atlas" },
      { op: "artifact.add", path: "/srv/out/Report-Final.pdf", note: "Quarterly numbers", producer: "bo", host: "server" },
      { op: "artifact.add", path: "https://example.org/deck/index.html", producer: "ada", kind: "deploy" },
    ] });
  }
  const paths = (data: Record<string, any>) => (data.artifacts as Array<{ path: string }>).map((artifact) => artifact.path).sort();

  it("matches part of a path, note, producer, or host, ignoring case", async () => {
    const name = workspaceName();
    await seed(name);
    expect(paths(await ok(name, "/v1/artifacts", { q: "ch12" }))).toEqual(["/home/ada/atlas/figures/ch12_3.svg"]);
    expect(paths(await ok(name, "/v1/artifacts", { q: "report-fin" }))).toEqual(["/srv/out/Report-Final.pdf"]);
    expect(paths(await ok(name, "/v1/artifacts", { q: "quarter" }))).toEqual(["/srv/out/Report-Final.pdf"]);
    expect(paths(await ok(name, "/v1/artifacts", { q: "ada" }))).toHaveLength(2);
    expect(paths(await ok(name, "/v1/artifacts", { q: "example.org/deck" }))).toEqual(["https://example.org/deck/index.html"]);
    expect((await ok(name, "/v1/artifacts", { q: 'say "hi" there' })).artifacts).toEqual([]);
  });

  it("matches a glob on the path, case-sensitive, and refuses queries the index cannot serve", async () => {
    const name = workspaceName();
    await seed(name);
    expect(paths(await ok(name, "/v1/artifacts", { q: "*/ch1?_*.svg" }))).toEqual(["/home/ada/atlas/figures/ch12_3.svg"]);
    expect(paths(await ok(name, "/v1/artifacts", { q: "*Report*" }))).toEqual(["/srv/out/Report-Final.pdf"]);
    expect(paths(await ok(name, "/v1/artifacts", { q: "*report*" }))).toEqual([]);
    for (const q of ["ab", "*.p*", ""]) {
      const refused = await request(name, "/v1/artifacts", { body: { q } });
      expect(refused.status, q).toBe(400);
    }
  });

  it("pages newest first and indexes artifacts written before the index existed", async () => {
    const name = workspaceName();
    await seed(name);
    const first = await ok(name, "/v1/artifacts", { q: "ada", limit: 1 });
    expect(first.artifacts[0].path).toBe("https://example.org/deck/index.html");
    const second = await ok(name, "/v1/artifacts", { q: "ada", limit: 1, cursor: first.next_cursor });
    expect(second.artifacts[0].path).toBe("/home/ada/atlas/figures/ch12_3.svg");
    expect(second.next_cursor).toBeNull();

    await runInDurableObject(stubOf(name), (_instance: unknown, state: DurableObjectState) => {
      state.storage.sql.exec("DELETE FROM artifact_trgm");
      state.storage.sql.exec("DELETE FROM meta WHERE key = 'artifact_trigrams'");
    });
    expect((await ok(name, "/v1/artifacts", { q: "ch12" })).artifacts).toEqual([]);
    await evictDurableObject(stubOf(name));
    expect(paths(await ok(name, "/v1/artifacts", { q: "ch12" }))).toEqual(["/home/ada/atlas/figures/ch12_3.svg"]);
  });
});

describe("MCP with the token in the path", () => {
  const listTools = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

  it("serves MCP at /mcp/<token> and refuses a wrong or revoked token", async () => {
    const name = workspaceName();
    const listed = await request(name, `/mcp/${TOKEN}`, { token: null, body: listTools });
    expect(listed.status, listed.text).toBe(200);
    const tools = (mcpResult(listed.text).tools as Array<{ name: string }>).map((tool) => tool.name);
    expect(tools).toEqual(expect.arrayContaining(["get_context", "commit", "list_issues", "list_projects", "brief", "search_artifacts"]));

    const called = await request(name, `/mcp/${TOKEN}/`, {
      token: null,
      body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "brief", arguments: {} } },
    });
    expect(called.status, called.text).toBe(200);
    expect(JSON.parse(mcpResult(called.text).content[0].text).ok).toBe(true);

    expect((await request(name, "/mcp/not-a-token", { token: null, body: listTools })).status).toBe(401);
    expect((await request(name, "/mcp/", { token: null, body: listTools })).status).toBe(401);
    const agent = await mint(name, { name: "temp", scopes: ["read"] });
    expect((await request(name, `/mcp/${agent.token}`, { token: null, body: listTools })).status).toBe(200);
    await ok(name, "/admin/tokens/revoke", { agent_id: "temp" });
    expect((await request(name, `/mcp/${agent.token}`, { token: null, body: listTools })).status).toBe(401);
    // The path form is for MCP only.
    expect((await request(name, `/v1/describe/${TOKEN}`, { token: null })).status).toBe(401);
  });
});
