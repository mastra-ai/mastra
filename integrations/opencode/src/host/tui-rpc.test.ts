import type { RpcEventPayload } from '@opencode/client';
import { expect, it } from 'vitest';
import { status } from '../../test/tui/fixtures/status.js';
import type { MastraOm, RpcSessionActivity, RpcStatus } from '../rpc.js';
import type { MastraOmClient } from './rpc-client.js';
import { subscribeEvents } from './tui-rpc.js';

type EventName = 'status.changed' | 'activity';
type Payload<Name extends EventName> = RpcEventPayload<typeof MastraOm, Name>;

// One event's stream; an aborted signal ends a subscription, as in the client.
function stream<T>() {
  const subscribers = new Set<(value: T) => void>();
  return {
    async *iterate(signal?: AbortSignal): AsyncGenerator<T> {
      const queue: T[] = [];
      let wake = () => {};
      const push = (value: T) => {
        queue.push(value);
        wake();
      };
      subscribers.add(push);
      signal?.addEventListener('abort', () => wake());
      try {
        while (!signal?.aborted) {
          const next = queue.shift();
          if (next !== undefined) yield next;
          else await new Promise<void>(resolve => (wake = resolve));
        }
      } finally {
        subscribers.delete(push);
      }
    },
    send: (value: T) => subscribers.forEach(push => push(value)),
    size: () => subscribers.size,
  };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

it('hands both events to their handlers until stopped', async () => {
  const streams: { [Name in EventName]: ReturnType<typeof stream<Payload<Name>>> } = {
    'status.changed': stream(),
    activity: stream(),
  };
  const events: MastraOmClient['events'] = {
    subscribe: (name, options) => streams[name].iterate(options?.signal),
    on: () => () => {},
  };
  const meta = { id: 'evt_1', created: 0, location: { directory: '/repo' } } as const;
  const seen: Array<RpcStatus['phase'] | RpcSessionActivity['kind']> = [];
  const stop = subscribeEvents(events, {
    status: next => seen.push(next.phase),
    activity: entry => seen.push(entry.kind),
  });
  await tick();
  streams['status.changed'].send({
    ...meta,
    type: 'rpc.mastra-om.status.changed',
    data: { status: status({ phase: 'observing' }) },
  });
  streams.activity.send({
    ...meta,
    type: 'rpc.mastra-om.activity',
    data: { sessionID: 'ses_a', at: 1, kind: 'activation', text: '' },
  });
  await tick();
  expect(seen).toEqual(['observing', 'activation']);
  stop();
  await tick();
  expect(streams['status.changed'].size() + streams.activity.size()).toBe(0);
});
