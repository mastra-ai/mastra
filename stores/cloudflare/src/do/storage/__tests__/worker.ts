/** The Worker the Durable Object tests run against: an object that holds stores and answers calls to them. */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DurableObjectState } from '@cloudflare/workers-types';
import { setRunFenceContext } from '@mastra/core/storage';
import type { RunFence, RunFenceScope } from '@mastra/core/storage';

import { CloudflareDOStorage } from '../../index';
import { decode, encode } from './codec';
import type { CallbackAnswer } from './codec';

export interface StorageCall {
  tablePrefix: string;
  /** Stores with the same prefix and another name stand in for two parts of an app that share the object. */
  store: string;
  domain: string;
  method: string;
  args: unknown[];
  /** The fence of the scope the test made the call in. */
  fence?: RunFence;
  answer?: CallbackAnswer;
}

export type StorageReply =
  | { result: unknown }
  | { error: unknown }
  /** The store called a callback argument, which only the tests can run. */
  | { callback: unknown };

const scopes = new AsyncLocalStorage<RunFenceScope | undefined>();
setRunFenceContext({ current: () => scopes.getStore(), run: (scope, fn) => scopes.run(scope, fn) });

export class StorageObject {
  #stores = new Map<string, CloudflareDOStorage>();

  constructor(private readonly ctx: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const body = JSON.parse(await request.text());
    if ('sql' in body) return Response.json(this.ctx.storage.sql.exec(body.sql, ...body.params).toArray());
    if ('calls' in body) return Response.json(await Promise.all(body.calls.map((call: unknown) => this.#answer(call))));
    return Response.json(await this.#answer(body));
  }

  async #answer(body: unknown): Promise<unknown> {
    let asked: { given: unknown } | undefined;
    const call: StorageCall = decode(body, () => (given: unknown) => {
      if (call.answer && JSON.stringify(encode(call.answer.given)) === JSON.stringify(encode(given))) {
        return call.answer.value;
      }
      asked = { given };
      throw new Error('The callback runs in the tests');
    });
    const key = `${call.tablePrefix}:${call.store}`;
    const storage =
      this.#stores.get(key) ??
      new CloudflareDOStorage({ storage: this.ctx.storage, tablePrefix: call.tablePrefix, disableInit: true });
    this.#stores.set(key, storage);

    let reply: StorageReply;
    try {
      const domain = (storage.stores as Record<string, any>)[call.domain];
      const scope = call.fence && { fenceFor: () => call.fence };
      reply = { result: await scopes.run(scope, async () => domain[call.method](...call.args)) };
    } catch (error) {
      reply = asked ? { callback: asked.given } : { error };
    }
    return encode(reply);
  }
}

export default {
  fetch(
    request: Request,
    env: { OBJECT: { idFromName(name: string): unknown; get(id: unknown): StorageObject } },
  ): Promise<Response> {
    return env.OBJECT.get(env.OBJECT.idFromName('test')).fetch(request);
  },
};
