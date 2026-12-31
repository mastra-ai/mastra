/**
 * Plain agents whose storage can't hold a thread ask for the thread lease without waiting for anything new first. One
 * extra `await` on the way would let another send slip in between, so the exact number of microtasks is checked. The
 * numbers were measured when every plain agent took the lease. The first call also asks storage what it can do.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { Agent } from '../agent';
import { AgentThreadStreamRuntime } from '../thread-stream-runtime';
import {
  ControlledLeasePubSub,
  createFakeThreadRun,
  createTextStreamModel,
  waitForCondition,
} from './signals-test-utils';

const thread = { resourceId: 'timing-resource', threadId: 'timing-thread' };

/** Resolves with the number of microtasks until the runtime first asks for the lease. */
function microtasksUntilLeaseIsAsked(pubsub: ControlledLeasePubSub): Promise<number> {
  return new Promise(resolve => {
    let count = 0;
    let asked = false;

    const onAsk = () => {
      asked = true;
      resolve(count);
    };
    pubsub.onAcquireLease = onAsk;
    pubsub.onTransferLease = onAsk;

    const tick = () => {
      count++;
      if (!asked && count < 200) queueMicrotask(tick);
    };
    queueMicrotask(tick);
  });
}

describe('the thread lease of a plain agent', () => {
  let agent: Agent;
  let runtime: AgentThreadStreamRuntime;
  let pubsub: ControlledLeasePubSub;

  beforeEach(async () => {
    const storage = new InMemoryStore();
    vi.spyOn(storage.stores.workflows!, 'supportsRunFencing').mockReturnValue(false);
    agent = new Agent({
      id: 'plain',
      name: 'Plain',
      instructions: 'Answer.',
      model: createTextStreamModel('hi'),
      memory: new MockMemory(),
    });
    new Mastra({ agents: { plain: agent }, logger: false, storage });
    expect(await agent.__findThreadStore()).toBeUndefined();
    vi.spyOn(agent, 'stream').mockRejectedValue(new Error('no run needed here'));

    runtime = new AgentThreadStreamRuntime();
    pubsub = new ControlledLeasePubSub();
  });

  it.each(['sendSignal', 'queueSignal'] as const)('%s asks for it as soon as it did', async method => {
    const asked = microtasksUntilLeaseIsAsked(pubsub);
    const signal = { type: 'user-message', contents: 'hello' };
    const { accepted } = runtime[method](agent, signal, { ...thread, ifIdle: { streamOptions: {} } }, pubsub);
    accepted.catch(() => {});

    expect(await asked).toBe(2);
  });

  it('a queued message asks for it as soon as it did after the run before it completed', async () => {
    let finish!: () => void;
    const finished = new Promise<void>(resolve => (finish = resolve));
    const runOptions = { memory: { resource: thread.resourceId, thread: thread.threadId } } as any;
    await runtime.registerRun(agent, createFakeThreadRun('first-run', finished), runOptions, pubsub);
    await runtime.queueSignal(agent, { type: 'user-message', contents: 'next' }, thread, pubsub).accepted;

    let asked: Promise<number> | undefined;
    const publish = pubsub.publish.bind(pubsub);
    vi.spyOn(pubsub, 'publish').mockImplementation((topic, event) => {
      if (event.data?.type === 'run-completed' && !asked) asked = microtasksUntilLeaseIsAsked(pubsub);
      return publish(topic, event);
    });

    finish();
    await waitForCondition(() => asked !== undefined);

    expect(await asked).toBe(1);
  });

  it('an idle `persist` signal starts to be saved before `sendSignal` returns', () => {
    const getMemory = vi.spyOn(agent, 'getMemory');

    const signal = { type: 'user-message', contents: 'note' };
    const { persisted } = runtime.sendSignal(agent, signal, { ...thread, ifIdle: { behavior: 'persist' } }, pubsub);

    expect(getMemory).toHaveBeenCalledTimes(1);
    expect(persisted).toBeInstanceOf(Promise);
  });
});
