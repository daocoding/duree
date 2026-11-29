declare namespace Cloudflare {
  interface Env {
    WORKSPACE: DurableObjectNamespace<import("./workspace").Workspace>;
    DUREE_WORKSPACE: string;
    /** Extra workspace names this hub may open, comma-separated. Any other name is refused before storage opens. */
    DUREE_WORKSPACES?: string;
    DUREE_ISSUE_PREFIX: string;
    DUREE_STATUSES: string;
    /** First issue number for new keys. The counter is only ever raised to it, never lowered. */
    DUREE_ISSUE_START?: string;
    DUREE_BOOTSTRAP_TOKEN?: string;
    DUREE_ALLOW_DEV_AUTH?: string;
    /** "1": every issue must name an existing project. */
    DUREE_REQUIRE_PROJECT?: string;
    /** Changes per agent per UTC day when the agent has no cap of its own. "0" = no cap. */
    DUREE_DAILY_CAP?: string;
    /** A collector silent for longer than this shows as stale in get_context. */
    DUREE_CAPTURE_STALE_HOURS?: string;
  }
}
