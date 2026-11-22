/** Shared record and tool shapes. */

export const SCHEMA_VERSION = 3;

export const SCOPES = [
  "read",
  "write:issues",
  "write:memory",
  "write:activity",
  "write:deck",
  "admin",
] as const;

export type Scope = (typeof SCOPES)[number];

export const ISSUE_FIELDS = [
  "title",
  "description",
  "status",
  "priority",
  "assignee",
  "labels",
  "parent_id",
  "project",
  "due",
] as const;

/** Status and assignee always require `expect`. Other fields accept it. */
export const GUARDED_ISSUE_FIELDS = ["status", "assignee"] as const;

export const LINK_TYPES = ["blocks", "relates", "duplicates"] as const;

/** Project lifecycle. A fixed list so every hub reads the same words. */
export const PROJECT_STATES = ["backlog", "planned", "started", "paused", "completed", "canceled"] as const;

export const PROJECT_FIELDS = ["name", "state", "description", "content"] as const;

/** Long project content always requires `expect`. Other fields accept it. */
export const GUARDED_PROJECT_FIELDS = ["content"] as const;

/** A collector writes on behalf of other agents and is watched for silence. */
export const AGENT_KINDS = ["agent", "collector"] as const;

export const MEMORY_SCOPES = ["shared", "private", "project"] as const;

export interface Actor {
  id: string;
  name: string;
  scopes: string[];
  kind?: string;
}

export interface Problem {
  index?: number;
  op?: string;
  message: string;
}

export interface Conflict {
  id: string;
  field: string;
  expected: number;
  actual: number;
  current: string | number | boolean | null;
  by: string;
}

export interface CommitSuccess {
  ok: true;
  commit_id: string;
  first_sync_id: number;
  last_sync_id: number;
  version: number;
  replayed: boolean;
  /** Old memory id to the new record created by memory.supersede. */
  created: Record<string, string>;
  applied: Array<{ op: string; id: string; sync_id: number }>;
}

export interface Quota {
  day: string;
  used: number;
  /** 0 means no cap. */
  cap: number;
  resets_at: string;
}

export interface CommitFailure {
  ok: false;
  error: "validation" | "conflict" | "forbidden" | "unauthorized" | "quota";
  version: number;
  problems?: Problem[];
  conflicts?: Conflict[];
  /** Set when error is "quota": nothing was written; resend the same commit after resets_at. */
  quota?: Quota;
}

export type CommitResult = CommitSuccess | CommitFailure;
