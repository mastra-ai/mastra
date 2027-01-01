/**
 * Runs `CloudflareDOStorage` inside a real Durable Object in workerd, for test suites that run in Node. A Durable
 * Object's storage can't be used from outside the object, so each call to a domain is sent to it.
 */
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@internal/lint/vitest';
import { RunFenceConflictError, isRunFenceConflictError, resolveRunFence } from '@mastra/core/storage';
import { Miniflare } from 'miniflare';
import { build } from 'tsdown';

import { CloudflareDOStorage } from '../../index';
import { decode, encode } from './codec';
import type { CallbackAnswer } from './codec';
import type { StorageCall, StorageReply } from './worker';

/** Answered from the Node copy of a domain: they only depend on the config. */
const LOCAL = /^(supports|validate|parse|__|constructor$)/;

async function bundleWorker(): Promise<string> {
  const { bundles } = await build({
    config: false,
    clean: false,
    entry: [fileURLToPath(new URL('./worker.ts', import.meta.url))],
    format: 'esm',
    platform: 'node',
    dts: false,
    write: false,
    logLevel: 'error',
    deps: { alwaysBundle: [/.*/], neverBundle: [/^node:/, /^cloudflare:/] },
    // Workspace packages resolve to their source, as they do in the tests.
    plugins: defineConfig({}).plugins as never,
    outputOptions: { codeSplitting: false },
  });
  const chunk = bundles[0]!.chunks.find(output => output.type === 'chunk' && output.isEntry);
  if (chunk?.type !== 'chunk') throw new Error('The test Worker was not bundled');
  return chunk.code;
}

export async function startDurableObject() {
  const mf = new Miniflare({
    modules: true,
    script: await bundleWorker(),
    compatibilityDate: '2025-05-05',
    compatibilityFlags: ['nodejs_compat'],
    durableObjects: { OBJECT: { className: 'StorageObject', useSQLite: true } },
  });

  const post = async (body: unknown) => {
    const response = await mf.dispatchFetch('http://object/', { method: 'POST', body: JSON.stringify(body) });
    if (!response.ok) throw new Error(await response.text());
    return response.json();
  };

  async function call(request: StorageCall): Promise<unknown> {
    let answer: CallbackAnswer | undefined;
    for (;;) {
      const reply: StorageReply = decode(await post(encode({ ...request, answer })));
      if ('result' in reply) return reply.result;
      if ('error' in reply) {
        // Constructed here, so it reaches the scope the call was made in.
        if (isRunFenceConflictError(reply.error)) {
          const { operation, ...fence } = (reply.error as { details: any }).details;
          throw new RunFenceConflictError(fence, operation);
        }
        throw reply.error;
      }
      const callback = Object.values(request.args[0] as object).find(value => typeof value === 'function');
      // A copy, since a callback may edit what it is given.
      answer = { given: structuredClone(reply.callback), value: callback(reply.callback) };
    }
  }

  const routes = new WeakMap<object, Pick<StorageCall, 'tablePrefix' | 'store' | 'domain'>>();
  const prototypes = new Map<object, object>();

  const remoteMethod = (method: string) =>
    function (this: object, ...args: unknown[]) {
      const runId = (args[0] as { runId?: string } | undefined)?.runId;
      return call({ ...routes.get(this)!, method, args, fence: resolveRunFence(this, undefined, runId) });
    };

  /**
   * A domain's prototype with its methods sent to the object. Tests watch or replace methods on it, as on the
   * prototype itself; the calls a store makes inside the object don't see that.
   */
  function remotePrototype(prototype: object): object {
    const existing = prototypes.get(prototype);
    if (existing) return existing;
    const remote: Record<string, unknown> = Object.create(prototype);
    // Up to the base class all storage domains share
    for (let level = prototype; Object.getPrototypeOf(level).constructor.name !== 'MastraBase';) {
      for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(level))) {
        if (typeof value === 'function' && !LOCAL.test(name)) remote[name] = remoteMethod(name);
      }
      level = Object.getPrototypeOf(level);
    }
    prototypes.set(prototype, remote);
    return remote;
  }

  return {
    /** A store in the object. Stores with the same prefix share their tables. */
    createStore(tablePrefix: string, store = 'store'): CloudflareDOStorage {
      const storage = new CloudflareDOStorage({ storage: {} as never, tablePrefix });
      for (const [domain, instance] of Object.entries(storage.stores as Record<string, object>)) {
        routes.set(instance, { tablePrefix, store, domain });
        Object.setPrototypeOf(instance, remotePrototype(Object.getPrototypeOf(instance)));
        if ('tryAdmitSignalRun' in instance) instance.tryAdmitSignalRun = remoteMethod('tryAdmitSignalRun');
      }
      return storage;
    },
    /** Calls a method once per argument in one request, where the calls can interleave. Separate requests rarely do. */
    async callTogether(domain: object, method: string, args: object[]): Promise<void> {
      const calls = args.map(arg => encode({ ...routes.get(domain)!, method, args: [arg] }));
      for (const reply of (await post({ calls })) as unknown[]) {
        const decoded: StorageReply = decode(reply);
        if ('error' in decoded) throw decoded.error;
      }
    },
    async query<T>(sql: string, ...params: (string | number)[]): Promise<T[]> {
      return (await post({ sql, params })) as T[];
    },
    stop: () => mf.dispose(),
  };
}
