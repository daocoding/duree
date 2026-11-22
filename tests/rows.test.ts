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

  it("reads only what a filter matches, and never more than one bounded walk", async () => {
    const name = workspaceName();
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(name));
    await ok(name, "/v1/commit", {
      client_txn_id: "projects",
      changes: [
        { op: "project.create", name: "Atlas" },
        { op: "project.create", name: "Rare", state: "completed" },
        ...Array.from({ length: 50 }, (_, k) => ({ op: "project.create", name: `Shelf ${k}` })),
      ],
    });
    for (let b = 0; b < 30; b++) {
      await ok(name, "/v1/commit", {
        client_txn_id: `events-${b}`,
        changes: Array.from({ length: 100 }, (_, k) => ({ op: "event.append", type: "note", summary: `filler ${b} ${k}`, actor: "loader", project: "Atlas" })),
      });
    }
    for (let b = 0; b < 6; b++) {
      await ok(name, "/v1/commit", {
        client_txn_id: `issues-${b}`,
        changes: Array.from({ length: 50 }, (_, k) => ({ op: "issue.create", title: `task ${b} ${k}`, project: "Atlas", assignee: "loader" })),
      });
    }
    for (let b = 0; b < 12; b++) {
      await ok(name, "/v1/commit", {
        client_txn_id: `artifacts-${b}`,
        changes: Array.from({ length: 25 }, (_, k) => ({ op: "artifact.add", path: `/home/ada/atlas/file-${b}-${k}.md`, note: `draft ${b} ${k}`, project: "Atlas" })),
      });
    }
    // One of each rare thing, buried under newer filler so a walk from the newest end has to go past it.
    await ok(name, "/v1/commit", {
      client_txn_id: "rare",
      changes: [
        { op: "event.append", type: "blocker", summary: "the one blocker", actor: "loader", project: "Atlas" },
        { op: "issue.create", title: "the one review", project: "Rare", status: "in_review" },
        { op: "artifact.add", path: "/home/ada/zeta/unique.txt", note: "only one", project: "Rare" },
      ],
    });
    for (let b = 0; b < 12; b++) {
      await ok(name, "/v1/commit", {
        client_txn_id: `after-${b}`,
        changes: Array.from({ length: 100 }, (_, k) => ({ op: "event.append", type: "note", summary: `after ${b} ${k}`, actor: "loader", project: "Atlas" })),
      });
    }

    const take = await countRows(stub);
    take();
    const reads: Record<string, number> = {};
    const read = async (key: string, path: string, body: unknown) => {
      const response = await ok(name, path, body);
      reads[key] = take().read;
      return response.data;
    };

    // Rare or absent values: an index finds the few matches, or none, without walking.
    const rare = {
      events_by_rare_project: ["/v1/events", { project: "Rare" }],
      events_by_absent_project: ["/v1/events", { project: "Nowhere" }],
      events_by_rare_actor: ["/v1/events", { actor: "nobody" }],
      events_by_rare_type: ["/v1/events", { type: "blocker" }],
      events_unsuperseded_in_rare_project: ["/v1/events", { unsuperseded: true, project: "Rare" }],
      issues_by_rare_status: ["/v1/issues", { status: ["in_review"] }],
      issues_by_rare_project: ["/v1/issues", { project: "Rare" }],
      issues_unassigned: ["/v1/issues", { assignee: null }],
      issues_by_absent_assignee: ["/v1/issues", { assignee: "nobody" }],
      artifacts_rare: ["/v1/artifacts", { q: "zeta" }],
      artifacts_absent: ["/v1/artifacts", { q: "qqqzzz" }],
      artifacts_glob: ["/v1/artifacts", { q: "/home/ada/zeta/*" }],
    } as const;
    for (const [key, [path, body]] of Object.entries(rare)) await read(key, path, body);
    // Full pages: about one page of rows.
    await read("events_page", "/v1/events", {});
    await read("issues_page", "/v1/issues", {});
    await read("artifacts_page", "/v1/artifacts", { q: "atlas" });
    // Two filters that the index for one cannot answer: a rare type inside a busy project.
    const first = await read("events_rare_type_in_busy_project", "/v1/events", { type: "blocker", project: "Atlas" });
    // 1,200 newer events sit above the blocker, so the first call stops at its walk limit with nothing to show.
    expect(first.events).toEqual([]);
    expect(first.next_cursor).toBeTruthy();
    let cursor = first.next_cursor as string | null;
    const found = [...(first.events as Array<{ summary: string }>)];
    let pages = 1;
    while (cursor) {
      const next = await read(`events_rare_type_in_busy_project_page_${++pages}`, "/v1/events", { type: "blocker", project: "Atlas", cursor });
      found.push(...(next.events as Array<{ summary: string }>));
      cursor = next.next_cursor as string | null;
    }

    // Row 0: the counter must see a full scan of the event log (4,200 events), or the small numbers mean nothing.
    await runInDurableObject(stub, (_instance: unknown, state: DurableObjectState) => {
      state.storage.sql.exec("SELECT count(*) FROM events").toArray();
    });
    expect(take().read).toBeGreaterThanOrEqual(3_000);

    for (const key of Object.keys(rare)) expect(reads[key], `${key} read ${reads[key]} rows`).toBeLessThan(40);
    for (const key of ["events_page", "issues_page", "artifacts_page"]) expect(reads[key], `${key} read ${reads[key]} rows`).toBeLessThan(300);
    for (const [key, value] of Object.entries(reads).filter(([key]) => key.startsWith("events_rare_type_in_busy_project"))) {
      expect(value, `${key} read ${value} rows`).toBeLessThan(1_300);
    }
    // Paging on still finds the one match: a bounded walk shortens pages, it never drops rows.
    expect(found.map((event) => event.summary)).toEqual(["the one blocker"]);
    expect(pages).toBeGreaterThan(1);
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
