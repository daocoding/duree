import { DurableObject } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { handleHttp } from "./http";
import { buildMcpServer } from "./mcp";
import { Store } from "./store";

const EXECUTION = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext;

export class Workspace extends DurableObject<Cloudflare.Env> {
  private readonly store: Store;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.store = new Store(ctx.storage, env);
    ctx.blockConcurrencyWhile(async () => {
      this.store.migrate();
      const token = env.DUREE_BOOTSTRAP_TOKEN;
      if (token) await this.store.ensureBootstrap(token);
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const workspace = request.headers.get("x-duree-workspace");
    if (workspace) this.store.noteWorkspace(workspace);
    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "duree", version: "0.1.0" });
    }

    // MCP also accepts the token as the last path segment, `/mcp/<token>`, for clients that
    // cannot send an Authorization header. Everything else takes the header only.
    const pathToken = /^\/mcp\/([^/]+)\/?$/.exec(url.pathname)?.[1];
    const header = request.headers.get("authorization") ?? "";
    const token = pathToken ?? /^Bearer\s+(\S+)$/i.exec(header)?.[1];
    if (!token) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    const actor = await this.store.actorFromToken(token);
    if (!actor) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });

    try {
      if (url.pathname === "/mcp" || pathToken) {
        const handler = createMcpHandler(() => buildMcpServer(this.store, actor), {
          route: "/mcp",
          responseMode: "json",
          allowedOriginHostnames: "*",
        });
        const mcpRequest = pathToken ? new Request(new URL(`/mcp${url.search}`, url), request) : request;
        return await handler(mcpRequest, this.env, EXECUTION);
      }
      return await handleHttp(this.store, actor, request);
    } catch (error) {
      const message = error instanceof Error ? error.message : "internal error";
      return Response.json({ ok: false, error: "internal", message }, { status: 500 });
    }
  }
}
