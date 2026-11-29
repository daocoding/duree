declare module "cloudflare:test" {
  export function runInDurableObject<R>(
    stub: DurableObjectStub,
    callback: (instance: unknown, state: DurableObjectState) => R | Promise<R>,
  ): Promise<R>;
  export function evictDurableObject(stub: DurableObjectStub): Promise<void>;
  export const SELF: Fetcher;
  export function listDurableObjectIds(namespace: DurableObjectNamespace<any>): Promise<DurableObjectId[]>;
}
