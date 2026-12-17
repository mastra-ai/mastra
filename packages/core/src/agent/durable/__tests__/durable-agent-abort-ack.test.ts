import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { PubSub } from '../../../events/pubsub';
import { UnixSocketPubSub } from '../../../events/unix-socket-pubsub';
import { Agent } from '../../agent';
import { ensureRemoteAbortListener, requestAcknowledgedAbort, subscribeToAbortRequests } from '../abort-transport';
import { AGENT_CONTROL_TOPIC, AgentControlEventTypes } from '../constants';
import { createDurableAgent } from '../create-durable-agent';
import { createEventedAgent } from '../create-evented-agent';
import { globalRunRegistry } from '../run-registry';
import type { RunRegistryEntry } from '../types';
import { clearRunEnded, markRunEnded } from '../workflows/shared/background-results';

/**
 * `requestAcknowledgedAbort` lets a process that does not own a run (e.g. the
 * server that received POST /runs/:runId/abort) tell whether the abort reached
 * the process executing it. See #28495.
 */
const transports: Array<{ name: string; setup: () => Promise<{ owner: PubSub; requester: PubSub }> }> = [
  {
    name: 'EventEmitterPubSub',
    setup: async () => {
      const pubsub = new EventEmitterPubSub();
      return { owner: pubsub, requester: pubsub };
    },
  },
  {
    name: 'UnixSocketPubSub',
    setup: async () => {
      const dir = await mkdtemp(join(tmpdir(), 'mastra-abort-ack-'));
      const socketPath = join(dir, 'events.sock');
      const owner = new UnixSocketPubSub(socketPath);
      const requester = new UnixSocketPubSub(socketPath);
      cleanups.push(async () => {
        await Promise.allSettled([requester.close(), owner.close()]);
        await rm(dir, { recursive: true, force: true });
      });
      return { owner, requester };
    },
  },
];

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe.each(transports)('requestAcknowledgedAbort over $name', ({ setup }) => {
  it('resolves true once the process executing the run applies the abort', async () => {
    const { owner, requester } = await setup();
    const runId = `acked-run-${globalThis.crypto.randomUUID()}`;
    const entry = { isPlaceholder: true } as RunRegistryEntry;
    globalRunRegistry.set(runId, entry);
    cleanups.push(async () => {
      entry.cleanup?.();
      globalRunRegistry.delete(runId);
    });
    await ensureRemoteAbortListener(owner, runId);

    await expect(requestAcknowledgedAbort(requester, runId)).resolves.toBe(true);
    expect(entry.abortSignal!.aborted).toBe(true);
  });

  // The executing process marks the run ended before it publishes FINISH, then keeps its listener through title
  // generation. The reader that sets `entry.ended` may live in another process, so the mark is all this one has.
  it('resolves false once the process executing the run has ended it', async () => {
    const { owner, requester } = await setup();
    const runId = `ended-run-${globalThis.crypto.randomUUID()}`;
    const entry = { isPlaceholder: true } as RunRegistryEntry;
    globalRunRegistry.set(runId, entry);
    cleanups.push(async () => {
      entry.cleanup?.();
      globalRunRegistry.delete(runId);
      clearRunEnded(runId, undefined);
    });
    await ensureRemoteAbortListener(owner, runId);
    markRunEnded(runId, undefined);

    await expect(requestAcknowledgedAbort(requester, runId, 300)).resolves.toBe(false);
    expect(entry.abortSignal!.aborted).toBe(false);
  });

  it('resolves false when no process is executing the run', async () => {
    const { requester } = await setup();
    const runId = `orphaned-run-${globalThis.crypto.randomUUID()}`;

    await expect(requestAcknowledgedAbort(requester, runId, 300)).resolves.toBe(false);
  });

  it('rejects when the abort request cannot be published', async () => {
    const { requester } = await setup();
    vi.spyOn(requester, 'publish').mockRejectedValue(new Error('pubsub down'));

    await expect(requestAcknowledgedAbort(requester, 'any-run', 300)).rejects.toThrow('pubsub down');
  });

  it.each(['subscribe', 'publish'] as const)(
    'resolves false within the deadline when %s stalls, and unsubscribes once it settles',
    async method => {
      const { requester } = await setup();
      const original = requester[method].bind(requester) as (...args: unknown[]) => Promise<void>;
      let release!: () => void;
      const stalled = new Promise<void>(resolve => {
        release = resolve;
      });
      vi.spyOn(requester, method).mockImplementation(async (...args: unknown[]) => {
        await stalled;
        return original(...args);
      });
      const unsubscribe = vi.spyOn(requester, 'unsubscribe');

      const result = await Promise.race([
        requestAcknowledgedAbort(requester, `stalled-run-${globalThis.crypto.randomUUID()}`, 200),
        new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), 1_000)),
      ]);
      expect(result).toBe(false);

      release();
      await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1));
    },
  );
});

/**
 * The server's run abort route answers with `__abortRunAcknowledged`. Only a
 * close this process performs, or the executor's answer, may confirm an abort.
 */
describe('DurableAgent.__abortRunAcknowledged', () => {
  const createAgent = (pubsub: PubSub) =>
    createDurableAgent({
      agent: new Agent({
        id: 'abort-ack-agent',
        name: 'Abort Ack Agent',
        instructions: 'Test',
        model: 'openai/gpt-4o',
      }),
      pubsub,
    });

  it('does not confirm a run this process only holds a registry entry for', async () => {
    // An evented run keeps its registry entry on the process that started it
    // while another process executes the steps. Here that executor is gone.
    const pubsub = new EventEmitterPubSub();
    const runId = `registry-only-run-${globalThis.crypto.randomUUID()}`;
    const controller = new AbortController();
    globalRunRegistry.set(runId, { abortController: controller, abortSignal: controller.signal } as RunRegistryEntry);
    cleanups.push(async () => {
      globalRunRegistry.delete(runId);
    });

    await expect(createAgent(pubsub).__abortRunAcknowledged(runId)).resolves.toBe(false);
    // The local controller is still flipped.
    expect(controller.signal.aborted).toBe(true);
  });

  it('confirms through an executor that drops its listener on the first abort request', async () => {
    const pubsub = new EventEmitterPubSub();
    const runId = `remote-run-${globalThis.crypto.randomUUID()}`;
    const publish = vi.spyOn(pubsub, 'publish');
    // The executing process unwinds as soon as it is told to abort, which tears
    // down its abort listener: it can answer exactly one request.
    let unsubscribe: (() => Promise<void>) | undefined;
    unsubscribe = await subscribeToAbortRequests(pubsub, runId, () => {
      void unsubscribe?.();
      unsubscribe = undefined;
    });
    cleanups.push(async () => {
      await unsubscribe?.();
    });

    await expect(createAgent(pubsub).__abortRunAcknowledged(runId)).resolves.toBe(true);
    const abortRequests = publish.mock.calls.filter(
      ([topic, event]) => topic === AGENT_CONTROL_TOPIC(runId) && event.type === AgentControlEventTypes.ABORT_REQUEST,
    );
    expect(abortRequests).toHaveLength(1);
  });

  // The durable, threaded and evented-with-thread owner cases are in
  // durable-agent-abort.test.ts. This one runs here because, on main, a run
  // started after a threadless run of the other agent kind in the same process
  // never reaches the model.
  it('confirms a threadless evented run executing in this process', async () => {
    const pubsub = new EventEmitterPubSub();
    cleanups.push(() => pubsub.close());
    let streaming: () => void;
    const modelCalled = new Promise<void>(resolve => {
      streaming = resolve;
    });
    // Holds the response open until the run is aborted.
    const model = new MockLanguageModelV2({
      doStream: async ({ abortSignal }: { abortSignal?: AbortSignal }) => {
        streaming();
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({ type: 'text-start', id: 'text-1' });
              abortSignal?.addEventListener(
                'abort',
                () => {
                  const err = new Error('Aborted');
                  err.name = 'AbortError';
                  controller.error(err);
                },
                { once: true },
              );
            },
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });
    const agent = createEventedAgent({
      agent: new Agent({
        id: 'abort-ack-evented-agent',
        name: 'Abort Ack Evented Agent',
        instructions: 'Test',
        model: model as LanguageModelV2,
      }),
      pubsub,
    });

    let abortPayload: { steps: { finishReason?: string }[] } | undefined;
    const { output, runId, cleanup } = await agent.stream('Go', {
      onAbort: data => {
        abortPayload = data;
      },
    });
    cleanups.push(async () => cleanup());

    await modelCalled;
    await expect(agent.__abortRunAcknowledged(runId)).resolves.toBe(true);
    await output.consumeStream();
    expect(abortPayload?.steps.at(-1)?.finishReason).toBe('abort');
  });
});
