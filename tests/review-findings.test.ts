// Regression tests from the 2026-11-28 review of Duree. Each test states the behaviour the
// review found broken; each failed before its fix.
import { env } from "cloudflare:workers";
import { SELF, evictDurableObject, listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { request, workspaceName } from "./helpers";

function commit(name: string, client_txn_id: string, changes: unknown[], token?: string) {
  return request(name, "/v1/commit", { body: { client_txn_id, changes }, token });
}

async function getIssue(name: string, id: string) {
  const got = await request(name, "/v1/get", { body: { ids: [id] } });
  return got.data.records[0] as Record<string, any>;
}

describe("finding 1: two edits to one issue in one commit", () => {
  it("keeps each field's version, so a stale status write still conflicts", async () => {
    const name = workspaceName();
    const made = await commit(name, "mk", [{ op: "issue.create", title: "versions" }]);
    const id = made.data.applied[0].id as string;

    let issue = await getIssue(name, id);
    const first = await commit(name, "s1", [
      { op: "issue.set", id, field: "status", value: "in_progress", expect: issue.field_versions.status ?? issue.version },
    ]);
    expect(first.data.ok, JSON.stringify(first.data)).toBe(true);
    issue = await getIssue(name, id);
    const staleStatus = issue.field_versions.status as number;

    const both = await commit(name, "s2", [
      { op: "issue.set", id, field: "status", value: "in_review", expect: staleStatus },
      { op: "issue.set", id, field: "assignee", value: "admin", expect: issue.field_versions.assignee ?? issue.version },
    ]);
    expect(both.data.ok, JSON.stringify(both.data)).toBe(true);
    issue = await getIssue(name, id);
    console.log("after two-field commit:", JSON.stringify({ status: issue.status, assignee: issue.assignee, field_versions: issue.field_versions, version: issue.version, staleStatus }));
    expect(issue.status).toBe("in_review");
    expect(issue.field_versions.status).not.toBe(staleStatus);

    // An agent still holding the old status version must be refused.
    const stale = await commit(name, "s3", [
      { op: "issue.set", id, field: "status", value: "done", expect: staleStatus },
    ]);
    console.log("stale write:", JSON.stringify({ ok: stale.data.ok, error: stale.data.error }));
    expect(stale.data.error).toBe("conflict");
  });

  it("refuses a commit that sets one field of one issue twice, and writes nothing", async () => {
    const name = workspaceName();
    const made = await commit(name, "mk", [{ op: "issue.create", title: "twice" }]);
    const id = made.data.applied[0].id as string;
    const issue = await getIssue(name, id);
    const v = issue.field_versions.status ?? issue.version;
    const twice = await commit(name, "t", [
      { op: "issue.set", id, field: "status", value: "in_progress", expect: v },
      { op: "issue.set", id, field: "status", value: "done", expect: v },
    ]);
    expect(twice.data.error).toBe("validation");
    expect(twice.data.problems[0].message).toContain("already set earlier in this commit");
    expect((await getIssue(name, id)).status).toBe("todo");
  });

  it("indexes the new title and the new description when both change in one commit", async () => {
    const name = workspaceName();
    const made = await commit(name, "mk", [{ op: "issue.create", title: "oldtitle", description: "olddescription" }]);
    const id = made.data.applied[0].id as string;
    const both = await commit(name, "td", [
      { op: "issue.set", id, field: "title", value: "freshtitle" },
      { op: "issue.set", id, field: "description", value: "freshdescription" },
    ]);
    expect(both.data.ok, JSON.stringify(both.data)).toBe(true);
    const hit = await request(name, "/v1/get_context", { body: { query: "freshtitle freshdescription" } });
    const old = await request(name, "/v1/get_context", { body: { query: "oldtitle" } });
    expect(JSON.stringify(hit.data)).toContain(id);
    expect(JSON.stringify(old.data)).not.toContain(id);
  });

  it("keeps both versions when one commit sets two fields of one project", async () => {
    const name = workspaceName();
    await commit(name, "mk", [{ op: "project.create", name: "Proj" }]);
    const read = async () => (await request(name, "/v1/get", { body: { ids: ["Proj"] } })).data.records[0] as Record<string, any>;
    let project = await read();
    await commit(name, "p1", [{ op: "project.set", id: "Proj", field: "state", value: "started", expect: project.field_versions.state ?? project.version }]);
    project = await read();
    const staleState = project.field_versions.state as number;
    const both = await commit(name, "p2", [
      { op: "project.set", id: "Proj", field: "state", value: "completed", expect: staleState },
      { op: "project.set", id: "Proj", field: "description", value: "done now" },
    ]);
    expect(both.data.ok, JSON.stringify(both.data)).toBe(true);
    project = await read();
    expect(project.field_versions.state).not.toBe(staleState);
    const stale = await commit(name, "p3", [{ op: "project.set", id: "Proj", field: "state", value: "started", expect: staleState }]);
    expect(stale.data.error).toBe("conflict");
  });

  it("control: the same two edits in separate commits keep both versions", async () => {
    const name = workspaceName();
    const made = await commit(name, "mk", [{ op: "issue.create", title: "versions" }]);
    const id = made.data.applied[0].id as string;
    let issue = await getIssue(name, id);
    await commit(name, "a", [{ op: "issue.set", id, field: "status", value: "in_progress", expect: issue.field_versions.status ?? issue.version }]);
    issue = await getIssue(name, id);
    const staleStatus = issue.field_versions.status as number;
    await commit(name, "b", [{ op: "issue.set", id, field: "status", value: "in_review", expect: staleStatus }]);
    issue = await getIssue(name, id);
    await commit(name, "c", [{ op: "issue.set", id, field: "assignee", value: "admin", expect: issue.field_versions.assignee ?? issue.version }]);
    const stale = await commit(name, "d", [{ op: "issue.set", id, field: "status", value: "done", expect: staleStatus }]);
    expect(stale.data.error).toBe("conflict");
  });
});

describe("finding 5: Chinese search", () => {
  it("finds an issue by its exact Chinese title, by part of it, and mixed with English", async () => {
    const name = workspaceName();
    await commit(name, "mk", [
      { op: "issue.create", title: "修复队列" },
      { op: "issue.create", title: "queue runner 修复" },
      { op: "issue.create", title: "control english title" },
    ]);
    const control = await request(name, "/v1/get_context", { body: { query: "english" } });
    const exact = await request(name, "/v1/get_context", { body: { query: "修复队列" } });
    const part = await request(name, "/v1/get_context", { body: { query: "队列" } });
    const mixed = await request(name, "/v1/get_context", { body: { query: "queue 修复" } });
    const titles = (r: any) => JSON.stringify(r.data).match(/修复队列|queue runner 修复|control english title/g) ?? [];
    console.log("search:", JSON.stringify({ control: titles(control), exact: titles(exact), part: titles(part), mixed: titles(mixed) }));
    expect(titles(control).length, "control must find the English title").toBeGreaterThan(0);
    expect(titles(exact)).toContain("修复队列");
    expect(titles(part)).toContain("修复队列");
    expect(titles(mixed)).toContain("queue runner 修复");
  });

  it("finds a single character, English written against Chinese, and does not match unrelated text", async () => {
    const name = workspaceName();
    await commit(name, "mk", [
      { op: "issue.create", title: "修复queue卡住" },
      { op: "issue.create", title: "部署脚本" },
    ]);
    const search = async (q: string) => JSON.stringify((await request(name, "/v1/get_context", { body: { query: q } })).data);
    expect(await search("queue")).toContain("修复queue卡住");
    expect(await search("卡住")).toContain("修复queue卡住");
    expect(await search("卡")).toContain("修复queue卡住");
    expect(await search("脚本")).toContain("部署脚本");
    expect(await search("脚本")).not.toContain("修复queue卡住");
    expect(await search("修复脚本")).not.toContain("部署脚本");
  });

  it("re-indexes documents written before the Chinese index existed, once", async () => {
    const name = workspaceName();
    const made = await commit(name, "mk", [{ op: "issue.create", title: "旧的中文标题" }]);
    const id = made.data.applied[0].id as string;
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(name));
    // Put the index back the way an older hub wrote it: the raw text, and no migration flag.
    await runInDurableObject(stub, (_instance: unknown, state: DurableObjectState) => {
      const sql = state.storage.sql;
      const row = sql.exec<{ rid: number; doc_id: string; entity: string; entity_id: string; title: string; text: string }>(
        "SELECT rowid AS rid, doc_id, entity, entity_id, title, text FROM search_docs WHERE entity_id = ?", id).one();
      sql.exec("DELETE FROM search_fts WHERE rowid = ?", row.rid);
      sql.exec("INSERT INTO search_fts(rowid, doc_id, entity, entity_id, title, text) VALUES (?, ?, ?, ?, ?, ?)",
        row.rid, row.doc_id, row.entity, row.entity_id, row.title, row.text);
      sql.exec("DELETE FROM meta WHERE key = 'search_cjk'");
    });
    const before = JSON.stringify((await request(name, "/v1/get_context", { body: { query: "中文" } })).data);
    expect(before, "control: the old-style index cannot find it").not.toContain(id);
    await evictDurableObject(stub);
    const after = JSON.stringify((await request(name, "/v1/get_context", { body: { query: "中文" } })).data);
    expect(after).toContain(id);
  });
});

describe("finding 4: workspace storage before authentication", () => {
  it("opens only the configured workspace, and creates no storage for any other name", async () => {
    const untouched = workspaceName();
    const strangerWrongToken = workspaceName();
    const strangerRightToken = workspaceName();
    const send = (workspace: string | null, token: string) =>
      SELF.fetch("http://duree.test/v1/issues", {
        method: "POST",
        headers: {
          ...(workspace ? { "x-duree-workspace": workspace } : {}),
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: "{}",
      });

    const named = await send("main", "test-token-not-a-secret");
    const unnamed = await send(null, "test-token-not-a-secret");
    const wrong = await send(strangerWrongToken, "wrong");
    const right = await send(strangerRightToken, "test-token-not-a-secret");
    const after = new Set((await listDurableObjectIds(env.WORKSPACE)).map((id) => id.toString()));
    const has = (n: string) => after.has(env.WORKSPACE.idFromName(n).toString());
    console.log("workspaces:", JSON.stringify({ named: named.status, unnamed: unnamed.status, wrong: wrong.status, right: right.status, main: has("main"), untouched: has(untouched), strangerWrongToken: has(strangerWrongToken), strangerRightToken: has(strangerRightToken) }));
    expect(named.status).toBe(200);
    expect(unnamed.status).toBe(200);
    expect(has("main"), "positive control: the configured workspace exists").toBe(true);
    expect(has(untouched), "negative control").toBe(false);
    expect(wrong.status).toBe(404);
    expect(right.status).toBe(404);
    expect(((await right.json()) as any).problems[0].message).toContain("no workspace named");
    expect(has(strangerWrongToken)).toBe(false);
    expect(has(strangerRightToken)).toBe(false);
  });
});
