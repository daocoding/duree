/** Working defaults. A deploy with no overlay uses these and nothing else. */
export const DEFAULTS = {
  version: 1,
  workspace: {
    default: "main",
    issue_prefix: "HUB",
    /** First issue number. New keys never go below it; imported keys may. */
    issue_start: 1,
    statuses: ["todo", "in_progress", "in_review", "done", "canceled"],
    require_project: false,
  },
  writes: {
    daily_cap: 2000,
    capture_stale_hours: 3,
  },
  auth: {
    bootstrap_admin: true,
    token_ttl_days: 0,
  },
  retrieval: {
    ranker: "lexical" as "lexical" | "hybrid",
    embed_model: "@cf/google/embeddinggemma-300m",
    rerank: false,
    rrf_k: 60,
    limits: { issue: 8, memory: 12, deck: 10, event: 10 },
  },
  deck: {
    module: "deck-placeholder",
  },
  retention: {
    change_log_days: 0,
  },
  export: {
    r2_nightly: false,
  },
  extensions: [] as string[],
};

export type DureeConfig = typeof DEFAULTS & {
  core?: string;
  agents?: string;
  workspaces?: string;
  ranking?: string;
};
