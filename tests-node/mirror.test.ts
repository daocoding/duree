import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(__dirname, "../bin/duree-mirror");

type Change = { sync_id: number; commit_id: string; entity: string; id: string; field: string | null; op: string; value: unknown; agent_id: string; at: string };

function change(n: number, value: unknown = { summary: `event ${n}` }): Change {
  return { sync_id: n, commit_id: `c_${n}`, entity: "event", id: `ev_${n}`, field: null, op: "event.append", value, agent_id: "agent_2", at: `2026-11-23T00:00:${String(n).padStart(2, "0")}Z` };
}

/**
 * A stand-in hub serving /v1/changes the way core/query.ts does: rows after `since`, at most
 * `page` per reply, `truncated` when more remain, `version` = the last number handed out.
 * `hidden` numbers exist on the hub but are not shown to this token.
 */
async function fakeHub(hub: { log: Change[]; head: number; hidden?: Set<number>; page?: number; status?: number }) {
  const asked: number[] = [];
  const server: Server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => (text += chunk));
    req.on("end", () => {
      const body = JSON.parse(text);
      asked.push(body.since);
      if (hub.status) {
        res.writeHead(hub.status, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      }
      const page = Math.min(body.limit, hub.page ?? 500);
      const rows = hub.log.filter((c) => c.sync_id > body.since && !hub.hidden?.has(c.sync_id));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: hub.head, since: body.since, truncated: rows.length > page, changes: rows.slice(0, page) }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  closers.push(() => new Promise<void>((done) => server.close(() => done())));
  return { url: `http://127.0.0.1:${port}`, asked };
}

function run(env: Record<string, string>, args: string[] = []) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
    execFile("python3", ["-I", SCRIPT, ...args], { env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), ...env } }, (error, stdout, stderr) => {
      done({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "duree-mirror-"));
  const tokenFile = join(dir, "token");
  writeFileSync(tokenFile, "duree_test_token_value\n", { mode: 0o600 });
  return { DUREE_TOKEN_FILE: tokenFile, DUREE_MIRROR_DB: join(dir, "mirror.sqlite") };
}

function held(path: string) {
  const db = new DatabaseSync(path);
  const rows = db.prepare("SELECT sync_id, value FROM changes ORDER BY sync_id").all() as Array<{ sync_id: number; value: string }>;
  const meta = Object.fromEntries((db.prepare("SELECT key, value FROM meta").all() as Array<{ key: string; value: string }>).map((r) => [r.key, r.value]));
  db.close();
  return { ids: rows.map((r) => r.sync_id), rows, meta };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

describe("duree-mirror", () => {
  it("copies every page, counts what the token is not shown, and resumes from the newest row", async () => {
    const hub = { log: range(1, 10).map((n) => change(n)), head: 10, hidden: new Set([4, 7]), page: 3 };
    const { url, asked } = await fakeHub(hub);
    const env = { ...setup(), DUREE_URL: url };

    const first = await run(env);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("copied 8; holds 8 changes up to #10, hub head #10, withheld 2");
    expect(first.stdout).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ duree-mirror: copied/); // each run is datable from the log
    const copy = held(env.DUREE_MIRROR_DB);
    expect(copy.ids).toEqual([1, 2, 3, 5, 6, 8, 9, 10]);
    expect(JSON.parse(copy.rows[0]!.value)).toEqual({ summary: "event 1" });
    expect(copy.meta.withheld).toBe("2");
    expect(asked).toEqual([0, 3, 8]); // three pages of three

    hub.log.push(change(11), change(12));
    hub.head = 12;
    asked.length = 0;
    const second = await run(env);
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("copied 2;");
    expect(asked).toEqual([9]); // re-reads #10, the newest it holds, then the new rows
    expect(held(env.DUREE_MIRROR_DB).ids).toEqual([1, 2, 3, 5, 6, 8, 9, 10, 11, 12]);

    const quiet = await run(env);
    expect(quiet.code).toBe(0);
    expect(quiet.stdout).toContain("copied 0;");

    const status = await run(env, ["--status"]);
    expect(status.stdout).toContain("holds 10 changes up to #12");
    expect(status.stdout).toContain("withheld 2");
  });

  it("stops when the newest held row comes back different", async () => {
    const hub = { log: range(1, 5).map((n) => change(n)), head: 5 };
    const { url } = await fakeHub(hub);
    const env = { ...setup(), DUREE_URL: url };
    expect((await run(env)).code).toBe(0);

    hub.log[4] = change(5, { summary: "rewritten" });
    const out = await run(env);
    expect(out.code).toBe(2);
    expect(out.stderr).toContain("change #5 differs from the stored copy");
    expect(JSON.parse(held(env.DUREE_MIRROR_DB).rows[4]!.value)).toEqual({ summary: "event 5" }); // never overwritten
    expect(held(env.DUREE_MIRROR_DB).meta.last_result).toContain("error:");
  });

  it("stops when the hub is behind the copy instead of reporting nothing new", async () => {
    const hub = { log: range(1, 6).map((n) => change(n)), head: 6 };
    const { url } = await fakeHub(hub);
    const env = { ...setup(), DUREE_URL: url };
    expect((await run(env)).code).toBe(0);

    hub.log = range(1, 2).map((n) => change(n));
    hub.head = 2; // a reset hub, or DUREE_URL now names another one
    const out = await run(env);
    expect(out.code).toBe(2);
    expect(out.stderr).toContain("hub head #2 is behind the copy's #6");
  });

  it("exits 1 when the token is missing or refused, and 3 when the hub is down", async () => {
    const env = setup();
    const refused = await fakeHub({ log: [], head: 0, status: 401 });
    const no = await run({ ...env, DUREE_URL: refused.url });
    expect(no.code).toBe(1);
    expect(no.stderr).toContain("token refused (401)");

    const missing = await run({ ...env, DUREE_URL: refused.url, DUREE_TOKEN_FILE: join(tmpdir(), "duree-no-such-token") });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("no token in");

    const down = await fakeHub({ log: [], head: 0 });
    await closers.pop()!();
    const dead = await run({ ...env, DUREE_URL: down.url });
    expect(dead.code).toBe(3);
    expect(dead.stderr).toContain("hub unreachable");
    expect(held(env.DUREE_MIRROR_DB).ids).toEqual([]);
  });
});
