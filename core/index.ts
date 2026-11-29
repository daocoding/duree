import "../extensions/bundle";

export { Workspace } from "./workspace";

const WORKSPACE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** The configured workspace, plus any listed in DUREE_WORKSPACES (comma-separated) for a multi-workspace hub. */
function allowedWorkspaces(env: Cloudflare.Env, configured: string): Set<string> {
  const listed = (env.DUREE_WORKSPACES ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return new Set([configured, ...listed]);
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return Response.json({ ok: true, service: "duree", version: "0.1.0" });
    }
    const configured = env.DUREE_WORKSPACE || "main";
    const name = request.headers.get("x-duree-workspace")?.trim() || configured;
    if (!WORKSPACE_NAME.test(name)) {
      return Response.json({ ok: false, error: "validation", problems: [{ message: "invalid workspace name" }] }, { status: 400 });
    }
    // Opening a Durable Object by a new name creates its storage before any token is checked,
    // so only the workspaces this hub is configured for may be opened at all.
    if (!allowedWorkspaces(env, configured).has(name)) {
      return Response.json(
        { ok: false, error: "not_found", problems: [{ message: `this hub has no workspace named ${name}` }] },
        { status: 404 },
      );
    }
    const headers = new Headers(request.headers);
    headers.set("x-duree-workspace", name);
    const forwarded = new Request(request, { headers });
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(name));
    return stub.fetch(forwarded);
  },
} satisfies ExportedHandler<Cloudflare.Env>;
