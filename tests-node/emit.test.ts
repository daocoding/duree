import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(__dirname, "../bin/duree-emit");

type Reply = { status: number; body: unknown };
type Seen = { headers: IncomingMessage["headers"]; body: any };

/** A stand-in hub: answers each POST with the next scripted reply and records what it got. */
async function fakeHub(replies: Reply[]) {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => (text += chunk));
    req.on("end", () => {
      seen.push({ headers: req.headers, body: JSON.parse(text) });
      const reply = replies.shift() ?? { status: 200, body: { ok: true } };
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, seen, close: () => new Promise<void>((done) => server.close(() => done())) };
}

/** A port nothing listens on: the hub is down. */
async function deadUrl() {
  const hub = await fakeHub([]);
  await hub.close();
  return hub.url;
}

function run(args: string[], env: Record<string, string>) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
    execFile("bash", [SCRIPT, ...args], { env: { PATH: process.env.PATH ?? "", HOME: env.HOME ?? tmpdir(), ...env } }, (error, stdout, stderr) => {
      done({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "duree-emit-"));
  const tokenFile = join(dir, "token");
  writeFileSync(tokenFile, "duree_test_token_value\n", { mode: 0o600 });
  return { dir, outbox: join(dir, "outbox"), tokenFile };
}

const waiting = (outbox: string) => (existsSync(outbox) ? readdirSync(outbox).filter((name) => name.endsWith(".json")) : []);

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

describe("duree-emit", () => {
  it("sends one event with its fields, the token as a header, and its own User-Agent", async () => {
    const hub = await fakeHub([{ status: 200, body: { ok: true } }]);
    closers.push(hub.close);
    const { outbox, tokenFile } = setup();
    const out = await run(
      ["decision", "Chose the outbox", "--project", "Atlas", "--refs", "a.md,b.md", "--priority", "high", "--session", "s-1", "--harness", "laptop-cli"],
      { DUREE_URL: hub.url, DUREE_TOKEN_FILE: tokenFile, DUREE_OUTBOX: outbox, DUREE_WORKSPACE: "main" },
    );
    expect(out.code, out.stderr).toBe(0);
    expect(out.stdout).toContain("✓ duree [decision] Atlas — Chose the outbox");
    expect(waiting(outbox)).toEqual([]);
    expect(hub.seen).toHaveLength(1);
    const { headers, body } = hub.seen[0]!;
    expect(headers.authorization).toBe("Bearer duree_test_token_value");
    expect(headers["user-agent"]).toBe("duree-emit/0.1");
    expect(headers["x-duree-workspace"]).toBe("main");
    const change = body.changes[0];
    expect(body.client_txn_id).toBe(change.id);
    expect(change).toMatchObject({
      op: "event.append", type: "decision", summary: "Chose the outbox", project: "Atlas",
      refs: ["a.md", "b.md"], details: { priority: "high", session: "s-1", harness: "laptop-cli" },
    });
    expect(Date.parse(change.ts)).toBeGreaterThan(Date.now() - 60_000);
  });

  it("keeps an event when the hub is down and sends it later, oldest first, with the same id and time", async () => {
    const { outbox, tokenFile } = setup();
    const down = await deadUrl();
    const first = await run(["output", "first while down"], { DUREE_URL: down, DUREE_TOKEN_FILE: tokenFile, DUREE_OUTBOX: outbox });
    expect(first.code, first.stderr).toBe(0);
    expect(first.stderr).toContain("saved, not sent (1 waiting)");
    await new Promise((done) => setTimeout(done, 1100));
    const second = await run(["output", "second while down"], { DUREE_URL: down, DUREE_TOKEN_FILE: tokenFile, DUREE_OUTBOX: outbox });
    expect(second.stderr).toContain("2 waiting");
    const saved = waiting(outbox).sort().map((name) => JSON.parse(readFileSync(join(outbox, name), "utf8")));
    expect((await run(["--pending"], { DUREE_OUTBOX: outbox })).stdout.trim()).toBe("2");

    const hub = await fakeHub([]);
    closers.push(hub.close);
    const flushed = await run(["--flush"], { DUREE_URL: hub.url, DUREE_TOKEN_FILE: tokenFile, DUREE_OUTBOX: outbox });
    expect(flushed.code, flushed.stderr).toBe(0);
    expect(waiting(outbox)).toEqual([]);
    expect(hub.seen.map((item) => item.body.changes[0].summary)).toEqual(["first while down", "second while down"]);
    expect(hub.seen.map((item) => item.body)).toEqual(saved);
  });

  it("holds the queue on a write-cap reply and keeps order", async () => {
    const hub = await fakeHub([{ status: 429, body: { ok: false, error: "quota", quota: { resets_at: "2026-11-23T00:00:00.000Z" } } }]);
    closers.push(hub.close);
    const { outbox, tokenFile } = setup();
    const out = await run(["output", "over the cap"], { DUREE_URL: hub.url, DUREE_TOKEN_FILE: tokenFile, DUREE_OUTBOX: outbox });
    expect(out.code).toBe(0);
    expect(out.stderr).toContain("resets 2026-11-23T00:00:00.000Z");
    expect(waiting(outbox)).toHaveLength(1);
  });

  it("moves a rejected event aside with the reason and does not block the ones after it", async () => {
    const hub = await fakeHub([
      { status: 400, body: { ok: false, error: "validation", problems: [{ message: "type must be a short lowercase identifier" }] } },
    ]);
    closers.push(hub.close);
    const { outbox, tokenFile } = setup();
    const bad = await run(["Not-A-Type", "bad type"], { DUREE_URL: hub.url, DUREE_TOKEN_FILE: tokenFile, DUREE_OUTBOX: outbox });
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("type must be a short lowercase identifier");
    expect(waiting(outbox)).toEqual([]);
    const rejected = readdirSync(join(outbox, "rejected"));
    expect(rejected.filter((name) => name.endsWith(".json"))).toHaveLength(1);
    expect(rejected.filter((name) => name.endsWith(".reason"))).toHaveLength(1);
    const next = await run(["output", "fine"], { DUREE_URL: hub.url, DUREE_TOKEN_FILE: tokenFile, DUREE_OUTBOX: outbox });
    expect(next.code, next.stderr).toBe(0);
  });

  it("saves but fails loudly when there is no token or the token is refused", async () => {
    const { outbox, dir } = setup();
    const none = await run(["output", "no token"], { DUREE_URL: "http://127.0.0.1:9", DUREE_TOKEN_FILE: join(dir, "missing"), DUREE_OUTBOX: outbox });
    expect(none.code).toBe(1);
    expect(none.stderr).toContain("no token");
    expect(waiting(outbox)).toHaveLength(1);

    const hub = await fakeHub([{ status: 401, body: { ok: false, error: "unauthorized" } }]);
    closers.push(hub.close);
    const refused = await run(["output", "bad token"], { DUREE_URL: hub.url, DUREE_TOKEN: "wrong", DUREE_OUTBOX: outbox });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("token refused (401)");
    expect(waiting(outbox)).toHaveLength(2);
  });
});
