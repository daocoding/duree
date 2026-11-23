import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { registeredExtensions } from "./extend";
import type { Store } from "./store";
import type { Actor } from "./types";

function toolText(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

const loose = z.object({}).passthrough();

/**
 * One stateless MCP server per request. The actor is already resolved from
 * the bearer token, and every tool is a single call into the workspace store.
 */
export function buildMcpServer(store: Store, actor: Actor): McpServer {
  const server = new McpServer({ name: "duree", version: "0.1.0" });

  server.registerTool(
    "get_context",
    {
      description: "One read per turn: ranked issues, memories, activity events, and active projects with their last activity, plus collector capture health, the global version, and changes since.",
      inputSchema: z.object({
        query: z.string().optional(),
        task_id: z.string().optional(),
        deck_id: z.string().optional(),
        since: z.number().optional(),
        kinds: z.array(z.string()).optional(),
        limit: z.object({
          issue: z.number().optional(),
          memory: z.number().optional(),
          deck: z.number().optional(),
          event: z.number().optional(),
          artifact: z.number().optional(),
          project: z.number().optional(),
        }).optional(),
        filters: z.record(z.string(), z.array(z.string())).optional(),
        rerank: z.boolean().optional(),
      }),
    },
    async (args) => toolText(store.getContext(actor, args)),
  );

  server.registerTool(
    "commit",
    {
      description: "One write per turn. Applies a batch atomically, or rejects it and returns current values on conflict. Retries with the same client_txn_id replay. Ops: project.create, project.set, issue.create, issue.set, issue.comment, issue.link, memory.add, memory.supersede, memory.archive, event.append, artifact.add, deck.append. An issue names an existing project. Each agent has a daily cap on written changes; error \"quota\" means nothing was written and the same commit can be resent after quota.resets_at.",
      inputSchema: z.object({
        client_txn_id: z.string(),
        deck_id: z.string().optional(),
        on_behalf_of: z.string().optional(),
        changes: z.array(loose).min(1).max(100),
      }),
    },
    async (args) => toolText(store.commit(actor, args)),
  );

  server.registerTool(
    "get",
    {
      description: "Full records by id, issue key, project name, or imported source id. history: true adds the last 50 changes to each record, newest first.",
      inputSchema: z.object({
        ids: z.array(z.string()).min(1).max(50),
        fields: z.array(z.string()).optional(),
        history: z.boolean().optional(),
      }),
    },
    async (args) => toolText(store.getRecords(actor, args)),
  );

  server.registerTool(
    "changes",
    {
      description: "Change feed after a sync id, in ascending order. A create carries the whole stored record; an update carries the field and its new value.",
      inputSchema: z.object({
        since: z.number().optional(),
        limit: z.number().optional(),
        entities: z.array(z.string()).optional(),
      }),
    },
    async (args) => toolText(store.changes(actor, args)),
  );

  server.registerTool(
    "list_events",
    {
      description: "Activity events in ts descending order, then sync id. Omit cursor for the first page. Pass next_cursor for the next page. The default page is 50 and a page is at most 200. With two or more filters a call reads at most 1,000 events, so a page can be short or even empty while next_cursor is set: keep paging until next_cursor is null.",
      inputSchema: z.object({
        since: z.string().optional(),
        actor: z.string().optional(),
        type: z.string().optional(),
        project: z.string().optional(),
        unsuperseded: z.boolean().optional(),
        limit: z.number().optional(),
        cursor: z.string().optional(),
      }),
    },
    async (args) => toolText(store.listEvents(actor, args)),
  );

  server.registerTool(
    "list_issues",
    {
      description: "Issues, most recently changed first. Filter by status (a list), assignee (a name, \"me\" for the caller, or null for unassigned), and project (name or id). An unknown status or project is an error. Default page 50, at most 200; pass next_cursor for the next page.",
      inputSchema: z.object({
        status: z.array(z.string()).optional(),
        assignee: z.string().nullable().optional(),
        project: z.string().optional(),
        limit: z.number().optional(),
        cursor: z.string().optional(),
      }),
    },
    async (args) => toolText(store.listIssues(actor, args)),
  );

  server.registerTool(
    "list_projects",
    {
      description: "Projects by last activity, newest first, optionally filtered by state (a list). Default page 50, at most 200; pass next_cursor for the next page.",
      inputSchema: z.object({
        state: z.array(z.string()).optional(),
        limit: z.number().optional(),
        cursor: z.string().optional(),
      }),
    },
    async (args) => toolText(store.listProjects(actor, args)),
  );

  server.registerTool(
    "brief",
    {
      description: "Catch-up in one call: open blockers (an actor's newest blocker on a project, until that actor reports on the project again), active streams (last active_minutes, default 45, last entry not done or blocker), activity since `since` (default 24 hours) grouped by actor and project, each actor's last own report against the last report about it (mute = others report on it while it is silent), and collector capture health.",
      inputSchema: z.object({
        since: z.string().optional(),
        active_minutes: z.number().optional(),
        quiet_hours: z.number().optional(),
        stale_hours: z.number().optional(),
        blocker_days: z.number().optional(),
      }),
    },
    async (args) => toolText(store.brief(actor, args)),
  );

  server.registerTool(
    "search_artifacts",
    {
      description: "Artifacts (files and URLs agents produced), newest first. q matches part of the path, note, project, producer, or host, ignoring case. A q with * or ? is a glob on the path, case-sensitive. q needs 3 characters in a row. Default page 50, at most 200; pass next_cursor for the next page.",
      inputSchema: z.object({
        q: z.string(),
        limit: z.number().optional(),
        cursor: z.string().optional(),
      }),
    },
    async (args) => toolText(store.searchArtifacts(actor, args)),
  );

  server.registerTool(
    "describe",
    {
      description: "Schema, enums, ops, caller identity, and the current version.",
      inputSchema: z.object({}),
    },
    async () => toolText(store.describe(actor)),
  );

  for (const extension of registeredExtensions()) {
    extension.registerTools?.(server, { store, actor });
  }

  server.registerTool(
    "issue_token",
    {
      description: "Admin: mint an agent token. The plaintext token is returned once. kind \"collector\" marks a writer whose silence get_context reports. daily_cap: 0 for no cap, or at least 100 changes per UTC day.",
      inputSchema: z.object({
        name: z.string(),
        scopes: z.array(z.string()).min(1),
        kind: z.string().optional(),
        daily_cap: z.number().int().optional(),
      }),
    },
    async (args) => toolText(await store.issueToken(actor, args.name, args.scopes, args.kind ?? "agent", args.daily_cap)),
  );

  server.registerTool(
    "set_daily_cap",
    {
      description: "Admin: set an agent's daily cap on written changes (by id or name). null returns it to the hub default; 0 removes the cap.",
      inputSchema: z.object({ agent: z.string(), daily_cap: z.number().int().nullable() }),
    },
    async (args) => toolText(store.setDailyCap(actor, args.agent, args.daily_cap)),
  );

  server.registerTool(
    "revoke_token",
    {
      description: "Admin: revoke an agent by id or name. Later calls with that token return 401.",
      inputSchema: z.object({ agent_id: z.string() }),
    },
    async (args) => toolText(store.revokeToken(actor, args.agent_id)),
  );

  return server;
}
