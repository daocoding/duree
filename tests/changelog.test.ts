import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { request, workspaceName } from "./helpers";

/** Every op the commit path accepts. The sweep below must touch each one, or it proves nothing about the missing ones. */
const ALL_OPS = [
  "project.create", "project.set", "issue.create", "issue.set", "issue.comment", "issue.link",
  "memory.add", "memory.supersede", "memory.archive", "event.append", "artifact.add", "deck.append",
];

/** Creates and the table their record lives in. */
const CREATES: Record<string, string> = {
  "project.create": "projects", "issue.create": "issues", "issue.comment": "issue_comments",
  "memory.add": "memories", "memory.supersede": "memories", "event.append": "events",
  "artifact.add": "artifacts", "deck.append": "deck_entries",
};

type Change = { sync_id: number; entity: string; id: string; field: string | null; op: string; value: any };

async function commit(name: string, txn: string, changes: unknown[]) {
  const out = await request(name, "/v1/commit", { body: { client_txn_id: txn, changes } });
  expect(out.data.ok, JSON.stringify(out.data.problems)).toBe(true);
  return out.data.applied as Array<{ op: string; id: string }>;
}

async function feed(name: string, since = 0): Promise<Change[]> {
  const out = await request(name, "/v1/changes", { body: { since, limit: 500 } });
  expect(out.data.truncated).toBe(false);
  return out.data.changes;
}

/**
 * Compare a create's change row with the row as stored, right after the commit that wrote it.
 * Later writes may refresh derived columns (a project's last_activity_at), which the log
 * carries as the events and issue changes they come from. The column list comes from SQLite itself
 * (PRAGMA table_info), not from the code under test, so a column the writer forgets fails here.
 * JSON columns must re-encode to the stored text byte for byte, so the log restores them exactly.
 */
async function expectWhole(name: string, change: Change) {
  const table = CREATES[change.op]!;
  const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(name));
  const { columns, row } = await runInDurableObject(stub, (_instance: unknown, state: DurableObjectState) => ({
    columns: state.storage.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((c) => c.name),
    row: state.storage.sql.exec(`SELECT * FROM ${table} WHERE id = ?`, change.id).toArray()[0] as Record<string, unknown>,
  }));
  expect(row, `${change.op} ${change.id} stored`).toBeTruthy();
  expect(Object.keys(change.value).sort(), `${change.op} carries every column of ${table}`).toEqual([...columns].sort());
  for (const column of columns) {
    const carried = change.value[column];
    const stored = row[column];
    if (carried !== null && typeof carried === "object") {
      expect(JSON.stringify(carried), `${change.op}.${column}`).toBe(stored);
    } else {
      expect(carried, `${change.op}.${column}`).toEqual(stored);
    }
  }
}

/** Check every change written since `since`; returns them. */
async function checkNew(name: string, since: number): Promise<Change[]> {
  const rows = await feed(name, since);
  expect(rows.length).toBeGreaterThan(0);
  for (const change of rows) if (CREATES[change.op]) await expectWhole(name, change);
  return rows;
}

describe("change log", () => {
  it("carries every create as the whole stored record, and every update as its field", async () => {
    const name = workspaceName();
    await request(name, "/v1/describe");

    const seen: Change[] = [];
    const step = async (txn: string, changes: unknown[]) => {
      const applied = await commit(name, txn, changes);
      seen.push(...(await checkNew(name, seen.at(-1)?.sync_id ?? 0)));
      return applied;
    };
    await step("project", [
      { op: "project.create", name: "Atlas", state: "started", description: "the river map", content: "plan: chart the delta" },
    ]);
    const parentId = (await step("parent", [{ op: "issue.create", title: "parent work", project: "Atlas" }]))[0]!.id;
    const more = await step("creates", [
      {
        op: "issue.create", title: "chart the north bank", description: "survey from the bridge", project: "Atlas",
        priority: 2, assignee: "ada", labels: ["field", "maps"], parent_id: parentId, due: "2026-12-01",
      },
      { op: "memory.add", content: "the bridge closes at dusk", kind: "fact", subject: "bridge hours", project: "Atlas",
        tags: ["access"], source_ref: "notes/bridge.md", confidence: 0.8, expires_at: "2027-01-01T00:00:00Z" },
      { op: "memory.add", content: "old ferry schedule", kind: "fact" },
      { op: "event.append", id: "ev-first", type: "started", summary: "survey begins", project: "Atlas" },
      { op: "event.append", id: "ev-second", type: "decision", summary: "survey from the bridge", status: "agreed",
        project: "Atlas", refs: ["notes/bridge.md"], supersedes: "ev-first", details: { session: "s1", harness: "test" } },
      { op: "artifact.add", id: "map-1", path: "maps/north-bank.svg", host: "studio", producer: "ada", project: "Atlas",
        kind: "render", note: "first pass", details: { pages: 1 } },
      { op: "deck.append", deck_id: "survey-deck", kind: "note", payload: { text: "bring the long lens" } },
    ]);
    const issueId = more[0]!.id;
    await step("comment", [{ op: "issue.comment", id: issueId, body: "bank is muddy past the bend" }]);
    const byOp = (op: string) => seen.filter((c) => c.op === op);

    // The fields that the old partial rows dropped are now in the log.
    const event = byOp("event.append").find((c) => c.value.source_id === "ev-second")!;
    expect(event.value.project).toBe("Atlas");
    expect(event.value.status).toBe("agreed");
    expect(event.value.refs).toEqual(["notes/bridge.md"]);
    expect(event.value.details).toEqual({ session: "s1", harness: "test" });
    expect(event.value.supersedes_id).toBe(byOp("event.append").find((c) => c.value.source_id === "ev-first")!.id);
    const issue = byOp("issue.create").find((c) => c.id === issueId)!;
    expect(issue.value).toMatchObject({ description: "survey from the bridge", assignee: "ada", priority: 2, due: "2026-12-01", parent_id: parentId });
    expect(issue.value.labels).toEqual(["field", "maps"]);
    expect(byOp("memory.add")[0]!.value).toMatchObject({ subject: "bridge hours", project: "Atlas", source_ref: "notes/bridge.md", confidence: 0.8 });
    expect(byOp("artifact.add")[0]!.value).toMatchObject({ host: "studio", producer: "ada", project: "Atlas", note: "first pass" });
    expect(byOp("deck.append")[0]!.value.payload).toEqual({ text: "bring the long lens" });
    expect(byOp("issue.comment")[0]!.value).toMatchObject({ issue_id: issueId, body: "bank is muddy past the bend" });

    const memories = byOp("memory.add");
    const projectId = byOp("project.create")[0]!.id;
    await commit(name, "updates", [
      { op: "memory.supersede", id: memories[0]!.id, content: "the bridge closes at dusk, except Fridays", expect: memories[0]!.value.version },
      { op: "memory.archive", id: memories[1]!.id },
      { op: "issue.set", id: issueId, field: "status", value: "in_progress", expect: issue.value.field_versions.status },
      { op: "project.set", id: projectId, field: "state", value: "paused" },
      { op: "issue.link", from_id: parentId, to_id: issueId, type: "blocks" },
    ]);
    const all = await feed(name);
    expect([...new Set(all.map((c) => c.op))].sort()).toEqual([...ALL_OPS].sort());

    const superseded = all.find((c) => c.op === "memory.supersede")!;
    await expectWhole(name, superseded);
    expect(superseded.value).toMatchObject({ supersedes_id: memories[0]!.id, subject: "bridge hours", status: "current" });
    expect(all.find((c) => c.op === "issue.set")!).toMatchObject({ field: "status", value: "in_progress" });
    expect(all.find((c) => c.op === "project.set")!).toMatchObject({ field: "state", value: "paused" });
    expect(all.find((c) => c.op === "memory.archive")!).toMatchObject({ field: "status", value: "archived" });
    expect(all.find((c) => c.op === "issue.link")!.value).toEqual({ from_id: parentId, to_id: issueId, type: "blocks" });
  });
});
