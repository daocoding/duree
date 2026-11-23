import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, renderWrangler, repoRoot, scanTree, SECRET_PATTERNS } from "../config/load";
import { ConfigError } from "../config/schema";
import { normalizeEvent } from "../core/records";
import { buildImportCommits } from "../core/import/jsonl";

describe("config", () => {
  it("matches the yaml defaults and renders an example overlay without secrets", () => {
    const loaded = loadConfig({ root: repoRoot(), overlayDir: "examples/minimal" });
    expect(loaded.config.workspace.issue_prefix).toBe("EX");
    expect(loaded.config.workspace.default).toBe("main");
    expect(loaded.config.retrieval.ranker).toBe("lexical");
    const rendered = renderWrangler(loaded);
    expect(rendered).not.toContain("DUREE_BOOTSTRAP_TOKEN");
    expect(rendered).not.toContain("DUREE_ALLOW_DEV_AUTH");
    expect(rendered).toContain("\"DUREE_ISSUE_PREFIX\": \"EX\"");
    expect(rendered).toContain("example-not-a-real-account");
  });

  it("renders an entry point that wrangler can resolve from dist/, and the write limits", () => {
    const loaded = loadConfig({ root: repoRoot(), overlayDir: "examples/minimal" });
    const rendered = JSON.parse(renderWrangler(loaded)) as { main: string; vars: Record<string, string> };
    // scripts/deploy writes this file to dist/, and wrangler resolves main relative to the file.
    expect(existsSync(resolve(loaded.root, "dist", rendered.main))).toBe(true);
    expect(rendered.vars).toMatchObject({ DUREE_REQUIRE_PROJECT: "0", DUREE_DAILY_CAP: "2000", DUREE_CAPTURE_STALE_HOURS: "3" });
  });

  it("serves a custom domain and can turn off the workers.dev address", () => {
    const dir = mkdtempSync(join(tmpdir(), "duree-domain-"));
    writeFileSync(join(dir, "hub.yaml"), "workspace:\n  issue_prefix: EX\n");
    writeFileSync(join(dir, "wrangler.overlay.toml"), 'name = "duree-x"\ncustom_domain = "duree.example.com"\nworkers_dev = false\n');
    const rendered = JSON.parse(renderWrangler(loadConfig({ root: repoRoot(), overlayDir: dir }))) as Record<string, unknown>;
    expect(rendered.routes).toEqual([{ pattern: "duree.example.com", custom_domain: true }]);
    expect(rendered.workers_dev).toBe(false);

    const plain = JSON.parse(renderWrangler(loadConfig({ root: repoRoot(), overlayDir: "examples/minimal" }))) as Record<string, unknown>;
    expect(plain.routes).toBeUndefined();
    expect(plain.workers_dev).toBeUndefined();

    for (const [line, field] of [
      ['custom_domain = "https://duree.example.com"', /custom_domain/],
      ['custom_domain = "duree.example.com/mcp"', /custom_domain/],
      ['custom_domain = "Duree.Example.com"', /custom_domain/],
      ['workers_dev = "no"', /workers_dev/],
      ["workers_dev = false", /workers_dev/],
    ] as const) {
      writeFileSync(join(dir, "wrangler.overlay.toml"), `${line}\n`);
      expect(() => loadConfig({ root: repoRoot(), overlayDir: dir }), line).toThrow(field);
    }
  });

  it("rejects a daily cap smaller than one full commit", () => {
    const dir = mkdtempSync(join(tmpdir(), "duree-cap-"));
    writeFileSync(join(dir, "hub.yaml"), "writes:\n  daily_cap: 50\n");
    expect(() => loadConfig({ root: repoRoot(), overlayDir: dir })).toThrow(/writes\.daily_cap/);
  });

  it("names the field path for an unknown key and a wrong type", () => {
    const root = repoRoot();
    const dir = mkdtempSync(join(tmpdir(), "duree-config-"));
    writeFileSync(join(dir, "hub.yaml"), "workspace:\n  issue_prefix: EX\n  extra: true\n");
    expect(() => loadConfig({ root, overlayDir: dir })).toThrow(ConfigError);
    try {
      loadConfig({ root, overlayDir: dir });
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect(`${(error as ConfigError).fieldPath} ${(error as ConfigError).message}`).toMatch(/extra|workspace/);
    }

    writeFileSync(join(dir, "hub.yaml"), "retrieval:\n  rerank: \"yes\"\n");
    try {
      loadConfig({ root, overlayDir: dir });
      throw new Error("expected config to fail");
    } catch (error) {
      if (error instanceof Error && error.message === "expected config to fail") throw error;
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).fieldPath).toContain("rerank");
    }
  });
});

describe("generic events", () => {
  it("keeps a source id, an issue link, and a supersede link", () => {
    const event = normalizeEvent({
      id: "e2",
      ts: "2026-06-01T00:00:00Z",
      actor: "ada",
      type: "correction",
      summary: "replaced the earlier note",
      refs: ["src/app.ts"],
      issue: "HUB-4",
      supersedes: "event:e1",
    });
    expect(event.ok).toBe(true);
    if (!event.ok) return;
    expect(event.value.supersedes_source).toBe("e1");
    expect(event.value.issue_ref).toBe("HUB-4");
    expect(event.value.ts).toBe("2026-06-01T00:00:00.000Z");
    expect(event.value.source_id).toBe("e2");
  });

  it("builds a stable client transaction id for the same rows", () => {
    const rows = [{ id: "e1", type: "note", summary: "hello", actor: "ada", ts: "2026-06-01T00:00:00Z" }];
    const first = buildImportCommits({ events: rows, defaultActor: "ada", client_txn_id: "batch-1" });
    const second = buildImportCommits({ events: rows, defaultActor: "ada", client_txn_id: "batch-1" });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.commits[0]?.client_txn_id).toBe(second.commits[0]?.client_txn_id);
    expect(first.commits[0]?.changes[0]?.op).toBe("event.append");
  });
});

describe("secret scan", () => {
  it("flags a sample key and accepts this repo", () => {
    const sample = `AKIA${"A".repeat(16)}`;
    expect(SECRET_PATTERNS.some((pattern) => pattern.re.test(sample))).toBe(true);
    expect(scanTree(repoRoot(), SECRET_PATTERNS)).toEqual([]);
  });
});
