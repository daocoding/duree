import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { countRows, request, workspaceName } from "./helpers";

async function ok(name: string, path: string, body?: unknown) {
  const response = await request(name, path, body === undefined ? {} : { body });
  expect(response.status, JSON.stringify(response.data).slice(0, 300)).toBe(200);
  return response;
}

describe("rows read per request stay flat as the store grows", () => {
  it("reads about the same rows at 1,000 events as at none", async () => {
    const name = workspaceName();
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(name));
    await ok(name, "/v1/describe");
    const take = await countRows(stub);
    await ok(name, "/v1/commit", { client_txn_id: "p", changes: [{ op: "project.create", name: "Atlas" }] });
    const created = await ok(name, "/v1/commit", { client_txn_id: "i", changes: [{ op: "issue.create", title: "first", project: "Atlas" }] });
    const issueId = created.data.applied[0].id as string;
    take();

    let fills = 0;
    const fill = async (count: number) => {
      for (let done = 0; done < count; done += 100, fills++) {
        await ok(name, "/v1/commit", {
          client_txn_id: `fill-${fills}`,
          changes: Array.from({ length: 100 }, (_, k) => ({
            op: "event.append", type: "note", summary: `filler ${fills} ${k}`, actor: "loader", project: "Atlas",
          })),
        });
      }
      take();
    };
    const measure = async (tag: string) => {
      const out: Record<string, number> = {};
      const step = async (key: string, path: string, body?: unknown) => {
        await ok(name, path, body);
        out[key] = take().read;
      };
      await step("event", "/v1/commit", { client_txn_id: `e-${tag}`, changes: [{ op: "event.append", type: "note", summary: `probe ${tag}`, project: "Atlas" }] });
      await step("supersede", "/v1/commit", { client_txn_id: `s-${tag}`, changes: [{ op: "event.append", type: "correction", summary: `fix ${tag}`, supersedes: `e-${tag}` }] });
      await step("issue_create", "/v1/commit", { client_txn_id: `c-${tag}`, changes: [{ op: "issue.create", title: `task ${tag}`, project: "Atlas" }] });
      await step("issue_title", "/v1/commit", { client_txn_id: `t-${tag}`, changes: [{ op: "issue.set", id: issueId, field: "title", value: `renamed ${tag}` }] });
      await step("comment", "/v1/commit", { client_txn_id: `m-${tag}`, changes: [{ op: "issue.comment", id: issueId, body: `note ${tag}` }] });
      await step("context", "/v1/get_context", {});
      await step("get_history", "/v1/get", { ids: [issueId], history: true });
      await step("describe", "/v1/describe");
      return out;
    };

    const before = await measure("a");
    await fill(1_000);
    const after = await measure("b");

    // Row 0: the counter must see a full scan, or every small number below means nothing.
    await runInDurableObject(stub, (_instance: unknown, state: DurableObjectState) => {
      state.storage.sql.exec("SELECT count(*) FROM events").toArray();
    });
    expect(take().read).toBeGreaterThanOrEqual(1_000);

    for (const key of Object.keys(before)) {
      expect(after[key], `${key}: ${before[key]} rows read before, ${after[key]} after 1,000 events`).toBeLessThanOrEqual(before[key]! + 15);
      expect(after[key], key).toBeLessThan(60);
    }
  });

  it("reports counts that match count(*)", async () => {
    const name = workspaceName();
    await ok(name, "/v1/commit", {
      client_txn_id: "mixed",
      changes: [
        { op: "project.create", name: "Counted" },
        { op: "issue.create", title: "one", project: "Counted" },
        { op: "memory.add", content: "a fact" },
        { op: "event.append", type: "note", summary: "an event" },
        { op: "artifact.add", path: "out/file.txt" },
      ],
    });
    await ok(name, "/v1/commit", { client_txn_id: "more", changes: [{ op: "event.append", type: "note", summary: "another" }] });
    const described = await ok(name, "/v1/describe");
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(name));
    const actual = await runInDurableObject(stub, (_instance: unknown, state: DurableObjectState) => {
      const out: Record<string, number> = {};
      for (const table of ["projects", "issues", "memories", "events", "artifacts", "changes"]) {
        out[table] = Number(state.storage.sql.exec(`SELECT count(*) AS n FROM ${table}`).one().n);
      }
      return out;
    });
    expect(described.data.counts).toEqual(actual);
    expect(actual.events).toBe(2);
  });
});
