import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { request, workspaceName } from "./helpers";

function commit(name: string, client_txn_id: string, changes: unknown[]) {
  return request(name, "/v1/commit", { body: { client_txn_id, changes } });
}

describe("projects", () => {
  it("requires an issue's project to exist and matches its name without case", async () => {
    const name = workspaceName();
    const made = await commit(name, "p", [{ op: "project.create", name: "Atlas", description: "maps" }]);
    expect(made.data.ok).toBe(true);
    const twice = await commit(name, "p2", [{ op: "project.create", name: "atlas" }]);
    expect(twice.status).toBe(400);
    expect(twice.data.problems[0].message).toContain("already exists");

    const typo = await commit(name, "i0", [{ op: "issue.create", title: "lost", project: "Atlsa" }]);
    expect(typo.status).toBe(400);
    expect(typo.data.problems[0].message).toContain("does not exist");

    const good = await commit(name, "i1", [{ op: "issue.create", title: "found", project: "ATLAS" }]);
    expect(good.data.ok).toBe(true);
    const got = await request(name, "/v1/get", { body: { ids: [good.data.applied[0].id] } });
    expect(got.data.records[0].project).toBe("Atlas");
    expect(got.data.records[0].project_id).toBe(made.data.applied[0].id);

    const renamed = await commit(name, "rn", [{ op: "project.set", id: "Atlas", field: "name", value: "Atlas Prime" }]);
    expect(renamed.data.ok).toBe(true);
    const again = await request(name, "/v1/get", { body: { ids: [good.data.applied[0].id, "atlas prime"] } });
    expect(again.data.records[0].project).toBe("Atlas Prime");
    expect(again.data.records[1].issues).toEqual({ todo: 1 });
  });

  it("lets a commit create a project and then use it, in that order only", async () => {
    const name = workspaceName();
    const ordered = await commit(name, "a", [
      { op: "project.create", name: "Beacon" },
      { op: "issue.create", title: "light it", project: "Beacon" },
    ]);
    expect(ordered.data.ok).toBe(true);
    const reversed = await commit(name, "b", [
      { op: "issue.create", title: "too early", project: "Cairn" },
      { op: "project.create", name: "Cairn" },
    ]);
    expect(reversed.status).toBe(400);
    const context = await request(name, "/v1/get_context", { body: {} });
    expect(context.data.projects.map((item: { name: string }) => item.name)).toEqual(["Beacon"]);
  });

  it("requires a project on every issue when the hub says so", async () => {
    const name = workspaceName();
    await request(name, "/v1/describe");
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(name));
    await runInDurableObject(stub, (_instance: unknown, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE meta SET value = '1' WHERE key = 'require_project'");
    });
    const bare = await commit(name, "bare", [{ op: "issue.create", title: "nowhere" }]);
    expect(bare.status).toBe(400);
    expect(bare.data.problems[0].message).toContain("project is required");
    const described = await request(name, "/v1/describe");
    expect(described.data.require_project).toBe(true);
  });

  it("guards long content with expect and keeps every version", async () => {
    const name = workspaceName();
    await commit(name, "p", [{ op: "project.create", name: "Delta", content: "plan v1: ship the river map" }]);
    const unguarded = await commit(name, "c0", [{ op: "project.set", id: "Delta", field: "content", value: "v2" }]);
    expect(unguarded.status).toBe(400);
    expect(unguarded.data.problems[0].message).toContain("expect is required");

    const read = await request(name, "/v1/get", { body: { ids: ["Delta"] } });
    const expectVersion = read.data.records[0].field_versions.content as number;
    const first = await commit(name, "c1", [
      { op: "project.set", id: "Delta", field: "content", expect: expectVersion, replace: { anchor: "v1", with: "v2" } },
    ]);
    expect(first.data.ok).toBe(true);
    const stale = await commit(name, "c2", [{ op: "project.set", id: "Delta", field: "content", expect: expectVersion, value: "v3" }]);
    expect(stale.status).toBe(409);
    expect(stale.data.conflicts[0].current).toBe("plan v2: ship the river map");

    const withHistory = await request(name, "/v1/get", { body: { ids: ["Delta"], history: true } });
    const record = withHistory.data.records[0];
    expect(record.content).toBe("plan v2: ship the river map");
    expect(record.history.map((entry: { op: string }) => entry.op)).toEqual(["project.set", "project.create"]);
    expect(record.history[0].value).toBe("plan v2: ship the river map");
    expect(record.history[1].value.content).toBe("plan v1: ship the river map");
    expect(record.history[0].by).toBe("admin");
  });

  it("shows active projects by last activity, moved only forward", async () => {
    const name = workspaceName();
    await commit(name, "p", [
      { op: "project.create", name: "Old", state: "started" },
      { op: "project.create", name: "Done", state: "completed" },
      { op: "project.create", name: "Fresh", state: "started", content: "quokka habitat survey" },
    ]);
    const stamp = new Date(Date.now() + 60_000).toISOString();
    await commit(name, "e1", [{ op: "event.append", type: "note", summary: "worked on it", project: "old", ts: stamp }]);
    await commit(name, "e2", [{ op: "event.append", type: "note", summary: "ancient import", project: "Old", ts: "2020-01-01T00:00:00Z" }]);
    const context = await request(name, "/v1/get_context", { body: {} });
    const names = context.data.projects.map((item: { name: string }) => item.name);
    expect(names[0]).toBe("Old");
    expect(names).not.toContain("Done");
    expect(context.data.projects[0].last_activity_at).toBe(stamp);

    const searched = await request(name, "/v1/get_context", { body: { query: "quokka", kinds: ["project"] } });
    expect(searched.data.projects.map((item: { name: string }) => item.name)).toEqual(["Fresh"]);
  });

  it("rejects an unknown state and an over-long description", async () => {
    const name = workspaceName();
    const state = await commit(name, "s", [{ op: "project.create", name: "Echo", state: "someday" }]);
    expect(state.data.problems[0].message).toContain("state must be one of");
    const long = await commit(name, "d", [{ op: "project.create", name: "Echo", description: "x".repeat(256) }]);
    expect(long.data.problems[0].message).toContain("put long text in content");
  });
});
