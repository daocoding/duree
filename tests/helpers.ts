import { env } from "cloudflare:workers";

export const TOKEN = "test-token-not-a-secret";

export function workspaceName(): string {
  return `t${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export async function request(
  name: string,
  path: string,
  options: { method?: string; body?: unknown; token?: string | null } = {},
): Promise<{ status: number; data: Record<string, any>; text: string }> {
  const headers = new Headers({
    "x-duree-workspace": name,
    accept: "application/json, text/event-stream",
  });
  if (options.token !== null) headers.set("authorization", `Bearer ${options.token ?? TOKEN}`);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(name));
  const response = await stub.fetch(
    new Request(`http://duree.test${path}`, {
      method: options.method ?? (options.body === undefined ? "GET" : "POST"),
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
  );
  const text = await response.text();
  let data: Record<string, any> = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { status: response.status, data, text };
}

/**
 * Count rows read and written by every SQL statement a Durable Object runs from now on.
 * Rows read are a daily limit on Cloudflare's free plan, so tests assert them like any other result.
 */
export async function countRows(stub: DurableObjectStub): Promise<() => { read: number; written: number }> {
  const { runInDurableObject } = await import("cloudflare:test");
  const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  await runInDurableObject(stub, (_instance: unknown, state: DurableObjectState) => {
    const sql = state.storage.sql as unknown as { exec: (...args: unknown[]) => SqlStorageCursor<Record<string, SqlStorageValue>> };
    const original = sql.exec.bind(sql);
    sql.exec = (...args: unknown[]) => {
      const cursor = original(...args);
      cursors.push(cursor);
      return cursor;
    };
  });
  return () => {
    let read = 0;
    let written = 0;
    for (const cursor of cursors.splice(0)) {
      try {
        cursor.toArray();
      } catch {
        // already consumed
      }
      read += cursor.rowsRead;
      written += cursor.rowsWritten;
    }
    return { read, written };
  };
}
