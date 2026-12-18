import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { z } from 'zod/v4';
import { DurableStepIds } from '../../../../agent/durable/constants';
import { enableThreadAdmission } from '../../../../agent/durable/thread-admission';
import { MockMemory } from '../../../../memory/mock';
import type { Processor } from '../../../../processors';
import { createTool } from '../../../../tools';
import {
  createSharedAgent,
  createSharedAgentInAnotherProcess,
  describeForAllEngines,
  useLoopScenarioAimock,
} from '../aimock-scenario';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => {
    release = resolve;
  });
  return { promise, release };
}

type ChatRequest = { messages?: { role: string; content?: unknown }[] };

const lastUser = (body: ChatRequest) =>
  String((body.messages ?? []).filter(message => message.role === 'user').at(-1)?.content ?? '');

async function drain(result: { fullStream: AsyncIterable<any> } | { output: { fullStream: AsyncIterable<any> } }) {
  const output = 'output' in result ? result.output : result;
  let text = '';
  const types: string[] = [];
  for await (const chunk of output.fullStream) {
    types.push(chunk.type);
    if (chunk.type === 'text-delta') text += chunk.payload.text;
  }
  return { text, types };
}

// Storage thread admission is opt-in and off by default (COR-1713). These scenarios turn it on for two Mastra
// instances that share storage but nothing else, as two servers of one deployment do. Neither instance sees the
// other's in-process thread runtime or pubsub lease, so only storage can serialize their turns.
describeForAllEngines(
  'Two servers answering the same conversation take turns (#30069, COR-1713)',
  engine => {
    const getMock = useLoopScenarioAimock();

    async function twoServers(extra: { inputProcessors?: Processor[] } = {}) {
      const llm = getMock();
      const log: string[] = [];
      const toolEntered = gate();
      const toolReleased = gate();
      const lookup = createTool({
        id: 'lookup',
        description: 'Look up the order.',
        inputSchema: z.object({ order: z.string() }),
        execute: async ({ order }) => {
          log.push(`tool:${order}`);
          toolEntered.release();
          await toolReleased.promise;
          log.push(`tool-done:${order}`);
          return { order, status: 'shipped' };
        },
      });
      const requests: ChatRequest[] = [];
      llm.on(
        {
          endpoint: 'chat',
          predicate: body => {
            const request = body as ChatRequest;
            if (!lastUser(request).includes('first')) return false;
            requests.push(request);
            return !(request.messages ?? []).some(message => message.role === 'tool');
          },
        },
        { toolCalls: [{ id: 'call_lookup', name: 'lookup', arguments: { order: 'A-1' } }] },
      );
      llm.on(
        { endpoint: 'chat', predicate: body => lastUser(body as ChatRequest).includes('first') },
        { content: 'Order A-1 has shipped.' },
      );
      llm.on(
        { endpoint: 'chat', predicate: body => lastUser(body as ChatRequest).includes('provider down') },
        { error: { message: 'provider unavailable' }, status: 500 },
      );
      llm.on(
        {
          endpoint: 'chat',
          predicate: body => {
            const request = body as ChatRequest;
            if (!lastUser(request).includes('second')) return false;
            requests.push(request);
            log.push('model:second');
            return true;
          },
        },
        { content: 'You are welcome.' },
      );

      const memory = new MockMemory({ options: { lastMessages: 20 } });
      const options = { engine, memory, tools: { lookup }, ...extra };
      const serverA = await createSharedAgent(llm, options);
      const serverB = await createSharedAgentInAnotherProcess(llm, serverA, options);
      enableThreadAdmission(serverA.mastra);
      enableThreadAdmission(serverB.mastra);
      return { serverA, serverB, memory, log, requests, toolEntered, toolReleased };
    }

    it('a message sent to another server while a reply is still running waits and sees that reply', async () => {
      const { serverA, serverB, memory, log, requests, toolEntered, toolReleased } = await twoServers();
      const thread = randomUUID();
      const resource = randomUUID();
      const opts = { memory: { thread, resource }, maxSteps: 3 };

      const first = serverA.agent.stream('first: where is my order?', opts);
      const firstDone = first.then(drain);
      try {
        await toolEntered.promise;
        const second = serverB.agent.stream('second: thanks!', opts);
        let secondStarted = false;
        void second.then(() => (secondStarted = true));
        await new Promise(resolve => setTimeout(resolve, 150));
        // The second turn is not started, and nothing of it is stored, while the first holds the thread.
        expect(secondStarted).toBe(false);
        expect(log).toEqual(['tool:A-1']);
        const store = (await memory.storage.getStore('memory'))!;
        const during = await store.listMessages({ threadId: thread, perPage: false });
        expect(JSON.stringify(during.messages)).not.toContain('second: thanks');

        toolReleased.release();
        expect((await firstDone).text).toBe('Order A-1 has shipped.');
        const secondDone = await drain(await second);
        expect(secondDone.text).toBe('You are welcome.');
        expect(secondDone.types).not.toContain('error');

        // The second server's model request carried the first turn, including the tool result it waited for.
        const secondRequest = JSON.stringify(requests.find(request => lastUser(request).includes('second'))!.messages);
        expect(secondRequest).toContain('first: where is my order?');
        expect(secondRequest).toContain('shipped');
        expect(secondRequest.indexOf('shipped')).toBeLessThan(secondRequest.indexOf('second: thanks!'));
        expect(log).toEqual(['tool:A-1', 'tool-done:A-1', 'model:second']);

        const { messages } = await store.listMessages({ threadId: thread, perPage: false });
        expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
        // Given back when the engine settles the run, which can be just after the reader saw it finish.
        await expect
          .poll(() => store.getThreadExecution({ threadId: thread, resourceId: resource }))
          .toEqual({ status: 'found', current: { kind: 'idle' } });
      } finally {
        toolReleased.release();
        await firstDone.catch(() => {});
      }
    }, 30_000);

    // Technical: the sending server never saw the run, so without storage it applied `ifIdle` and only persisted the
    // message. Storage names the thread's run, the message becomes a row only that run takes, and its next model
    // request reads it. (#31495)
    it('a message sent to another server while a reply is running reaches that reply (#31495)', async () => {
      const { serverA, serverB, memory, toolEntered, toolReleased } = await twoServers();
      const llm = getMock();
      const followUps: ChatRequest[] = [];
      llm.on(
        {
          endpoint: 'chat',
          predicate: body => {
            const matched = lastUser(body as ChatRequest).includes('also:');
            if (matched) followUps.push(body as ChatRequest);
            return matched;
          },
        },
        { content: 'Both orders have shipped.' },
      );
      const thread = randomUUID();
      const resource = randomUUID();
      const opts = { memory: { thread, resource }, maxSteps: 3 };
      const firstDone = serverA.agent.stream('first: where is my order?', opts).then(drain);
      try {
        await toolEntered.promise;
        const store = (await memory.storage.getStore('memory'))!;
        const lookup = await store.getThreadExecution({ threadId: thread, resourceId: resource });
        const runningRunId = lookup.status === 'found' && lookup.current.kind === 'managed' && lookup.current.execution;
        expect(runningRunId).toBeTruthy();

        const sent = serverB.agent.sendMessage('also: and order B-2?', {
          resourceId: resource,
          threadId: thread,
          ifIdle: { behavior: 'persist' },
        });
        expect(await sent.accepted).toEqual({ action: 'deliver', runId: (runningRunId as { runId: string }).runId });

        toolReleased.release();
        expect((await firstDone).text).toBe('Both orders have shipped.');
        expect(JSON.stringify(followUps[0]!.messages)).toContain('and order B-2?');
        await expect
          .poll(() => store.getThreadExecution({ threadId: thread, resourceId: resource }))
          .toEqual({ status: 'found', current: { kind: 'idle' } });
        // Answered once: nothing is left for a later turn to answer again.
        expect(await store.listPendingSignals({ threadId: thread })).toEqual([]);
      } finally {
        toolReleased.release();
        await firstDone.catch(() => {});
      }
    }, 30_000);

    it('a message sent to a server once the other reply ended is treated as idle', async () => {
      const { serverA, serverB, memory } = await twoServers();
      const thread = randomUUID();
      const resource = randomUUID();
      const opts = { memory: { thread, resource }, maxSteps: 3 };
      expect((await drain(await serverA.agent.stream('second: hello', opts))).text).toBe('You are welcome.');
      const store = (await memory.storage.getStore('memory'))!;
      await expect
        .poll(() => store.getThreadExecution({ threadId: thread, resourceId: resource }))
        .toEqual({ status: 'found', current: { kind: 'idle' } });
      const sent = serverB.agent.sendMessage('note: for later', {
        resourceId: resource,
        threadId: thread,
        ifIdle: { behavior: 'persist' },
      });
      expect(await sent.accepted).toEqual({ action: 'persist' });
      await sent.persisted;
      const { messages } = await store.listMessages({ threadId: thread, perPage: false });
      expect(JSON.stringify(messages)).toContain('note: for later');
    }, 30_000);

    // Technical: on a server with no record of the thread, the idle persist runs under a short turn of its own.
    // `accepted` resolves once that turn holds the thread; only `persisted` waits for, and reports, the write.
    it('a note sent to an idle conversation is accepted before slow storage saves it, and a failed save rejects only persisted', async () => {
      const { serverA, serverB, memory } = await twoServers();
      const thread = randomUUID();
      const resource = randomUUID();
      expect(
        (await drain(await serverA.agent.stream('second: hello', { memory: { thread, resource }, maxSteps: 3 }))).text,
      ).toBe('You are welcome.');
      const store = (await memory.storage.getStore('memory'))!;
      await expect
        .poll(() => store.getThreadExecution({ threadId: thread, resourceId: resource }))
        .toEqual({ status: 'found', current: { kind: 'idle' } });

      const saving = gate();
      const saveReleased = gate();
      const save = store.saveMessages.bind(store);
      store.saveMessages = async args => {
        if (!JSON.stringify(args.messages).includes('note:')) return save(args);
        saving.release();
        await saveReleased.promise;
        throw new Error('disk full');
      };
      try {
        const sent = serverB.agent.sendMessage('note: for later', {
          resourceId: resource,
          threadId: thread,
          ifIdle: { behavior: 'persist' },
        });
        const persisted = sent.persisted!.then(
          () => 'saved',
          (error: Error) => error.message,
        );
        await saving.promise;
        const receipt = await Promise.race([
          sent.accepted,
          new Promise(resolve => setTimeout(() => resolve('still waiting for storage'), 5_000)),
        ]);
        expect(receipt).toEqual({ action: 'persist' });
        saveReleased.release();
        expect(await persisted).toBe('disk full');
      } finally {
        saveReleased.release();
        store.saveMessages = save;
      }
      const { messages } = await store.listMessages({ threadId: thread, perPage: false });
      expect(JSON.stringify(messages)).not.toContain('note: for later');
      // The failed write gave the conversation back: the next note is saved.
      const retry = serverB.agent.sendMessage('note: try again', {
        resourceId: resource,
        threadId: thread,
        ifIdle: { behavior: 'persist' },
      });
      expect(await retry.accepted).toEqual({ action: 'persist' });
      await retry.persisted;
      const after = await store.listMessages({ threadId: thread, perPage: false });
      expect(JSON.stringify(after.messages)).toContain('note: try again');
    }, 30_000);

    /** Two servers whose reply asks the customer a question and parks on server A until it is answered. */
    async function parkedOnQuestion() {
      const llm = getMock();
      const ask = createTool({
        id: 'ask',
        description: 'Ask the customer which user to find.',
        inputSchema: z.object({}),
        suspendSchema: z.object({ question: z.string() }),
        resumeSchema: z.object({ name: z.string() }),
        execute: async (_input, context) => {
          if (!context?.agent?.resumeData) return context?.agent?.suspend({ question: 'Which user?' });
          return { found: context.agent.resumeData.name };
        },
      });
      const requests: ChatRequest[] = [];
      const mentionsLookup = (body: unknown) => JSON.stringify((body as ChatRequest).messages).includes('lookup:');
      llm.on(
        {
          endpoint: 'chat',
          predicate: body =>
            mentionsLookup(body) && !(body as ChatRequest).messages?.some(message => message.role === 'tool'),
        },
        { toolCalls: [{ id: 'call_ask', name: 'ask', arguments: {} }] },
      );
      llm.on(
        {
          endpoint: 'chat',
          predicate: body => {
            if (!mentionsLookup(body)) return false;
            requests.push(body as ChatRequest);
            return true;
          },
        },
        { content: 'Found Dero.' },
      );
      const memory = new MockMemory({ options: { lastMessages: 20 } });
      const options = { engine, memory, tools: { ask } };
      const serverA = await createSharedAgent(llm, options);
      const serverB = await createSharedAgentInAnotherProcess(llm, serverA, options);
      enableThreadAdmission(serverA.mastra);
      enableThreadAdmission(serverB.mastra);
      const thread = randomUUID();
      const resource = randomUUID();
      const store = (await memory.storage.getStore('memory'))!;
      const workflows = (await serverA.mastra.getStorage().getStore('workflows'))!;
      const held = async () => {
        const lookup = await store.getThreadExecution({ threadId: thread, resourceId: resource });
        return lookup.status === 'found' && lookup.current.kind === 'managed' ? lookup.current.execution : undefined;
      };

      const started = await serverA.agent.stream('lookup: find a user', {
        memory: { thread, resource },
        maxSteps: 3,
        closeOnSuspend: true,
      });
      const runId = ('runId' in started ? started.runId : (started as any).output.runId) as string;
      expect((await drain(started)).types).toContain('tool-call-suspended');
      await expect.poll(held).toMatchObject({ runId, state: 'parked' });
      const loopSnapshot = () => workflows.loadWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId });
      return { serverA, serverB, store, thread, resource, runId, held, requests, loopSnapshot };
    }

    it('a reply waiting on a question holds the conversation, and the answer sent to another server finishes it', async () => {
      // Technical: the persisted suspension parks the run's thread record; the resume takes it back under its own
      // claim and the run's settle gives it back.
      const { serverB, store, thread, resource, runId } = await parkedOnQuestion();
      const resumed = await serverB.agent.resume(runId, { name: 'Dero' }, { toolCallId: 'call_ask' } as any);
      expect((await drain(resumed as any)).text).toBe('Found Dero.');
      await expect
        .poll(() => store.getThreadExecution({ threadId: thread, resourceId: resource }))
        .toEqual({ status: 'found', current: { kind: 'idle' } });
    }, 30_000);

    // Technical: the message becomes a row for the parked run, not a turn beside it, and the resume in the other
    // process takes it at its next model request. (#30797)
    it('a message sent to another server while a reply waits on a question reaches that reply once answered', async () => {
      const { serverB, runId, thread, resource, requests, held } = await parkedOnQuestion();
      const sent = serverB.agent.sendMessage('note: it is for order B-2', {
        resourceId: resource,
        threadId: thread,
        ifIdle: { behavior: 'wake' },
      });
      expect(await sent.accepted).toEqual({ action: 'deliver', runId });
      // No turn started beside the parked run.
      expect(await held()).toMatchObject({ runId, state: 'parked' });

      const resumed = await serverB.agent.resume(runId, { name: 'Dero' }, { toolCallId: 'call_ask' } as any);
      expect((await drain(resumed as any)).text).toBe('Found Dero.');
      expect(JSON.stringify(requests.at(-1)!.messages)).toContain('it is for order B-2');
    }, 30_000);

    it('a refused answer leaves the question answerable, and the conversation as it was', async () => {
      const { serverA, serverB, runId, held } = await parkedOnQuestion();
      const parked = await held();
      const refused = await serverB.agent
        .resume(runId, { wrong: true } as any, { toolCallId: 'call_ask' } as any)
        .catch(error => error);
      expect(refused).toBeInstanceOf(Error);
      expect(await held()).toEqual(parked);
      const resumed = await serverA.agent.resume(runId, { name: 'Dero' }, { toolCallId: 'call_ask' } as any);
      expect((await drain(resumed as any)).text).toBe('Found Dero.');
    }, 30_000);

    it("a stop whose close can't reach storage keeps the parked reply's saved state", async () => {
      const { serverA, store, runId, held, loopSnapshot } = await parkedOnQuestion();
      const parked = await held();
      const transition = store.transitionThreadExecution.bind(store);
      store.transitionThreadExecution = async input => {
        if (input.next === null) throw new Error('connection reset');
        return transition(input);
      };
      try {
        serverA.agent.abortRunStream(runId);
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(await loopSnapshot()).not.toBeNull();
        expect(await held()).toEqual(parked);
      } finally {
        store.transitionThreadExecution = transition;
      }
      await expect(serverA.agent.__abortRunAcknowledged(runId)).resolves.toBe(true);
      await expect.poll(held).toBeUndefined();
    }, 30_000);

    it("a reply cut off by its deadline whose release can't reach storage keeps its saved state", async () => {
      const llm = getMock();
      const hang = Promise.withResolvers<unknown>();
      const hanging = createTool({
        id: 'hanging',
        description: 'Never returns.',
        inputSchema: z.object({}),
        execute: async () => hang.promise,
      });
      llm.on(
        { endpoint: 'chat', predicate: body => lastUser(body as ChatRequest).includes('deadline:') },
        { toolCalls: [{ id: 'call_hang', name: 'hanging', arguments: {} }] },
      );
      const memory = new MockMemory({ options: { lastMessages: 20 } });
      const server = await createSharedAgent(llm, { engine, memory, tools: { hanging } });
      enableThreadAdmission(server.mastra);
      const thread = randomUUID();
      const resource = randomUUID();
      const store = (await memory.storage.getStore('memory'))!;
      const workflows = (await server.mastra.getStorage().getStore('workflows'))!;
      const transition = store.transitionThreadExecution.bind(store);
      store.transitionThreadExecution = async input => {
        if (input.next === null) throw new Error('connection reset');
        return transition(input);
      };
      try {
        const started = await server.agent.stream('deadline: take your time', {
          memory: { thread, resource },
          maxSteps: 3,
          modelSettings: { timeout: { totalMs: 300 } },
        });
        const runId = ('runId' in started ? started.runId : (started as any).output.runId) as string;
        expect((await drain(started)).types).toContain('error');
        // The deadline's close is retried, then given up on.
        await new Promise(resolve => setTimeout(resolve, 2_000));
        expect(await store.getThreadExecution({ threadId: thread, resourceId: resource })).toMatchObject({
          current: { kind: 'managed', execution: { runId } },
        });
        expect(
          await workflows.loadWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId }),
        ).not.toBeNull();
      } finally {
        store.transitionThreadExecution = transition;
        hang.resolve({});
      }
    }, 30_000);

    it('input naming another run, or scopes, never reaches the reply running on another server', async () => {
      const { serverA, serverB, memory, toolEntered, toolReleased } = await twoServers();
      const thread = randomUUID();
      const resource = randomUUID();
      const opts = { memory: { thread, resource }, maxSteps: 3 };
      const store = (await memory.storage.getStore('memory'))!;
      const firstDone = serverA.agent.stream('first: where is my order?', opts).then(drain);
      try {
        await toolEntered.promise;
        const lookup = await store.getThreadExecution({ threadId: thread, resourceId: resource });
        const running = (lookup as any).current.execution.runId as string;
        const target = { resourceId: resource, threadId: thread };
        expect(await serverB.agent.sendMessage('also: pinned', { ...target, runId: 'another-run' }).accepted).toEqual({
          action: 'blocked',
          reason: 'thread-blocked',
          runId: running,
        });
        expect(await serverB.agent.sendMessage('also: scoped', { ...target, scopes: ['org:acme'] }).accepted).toEqual({
          action: 'blocked',
          reason: 'scope-mismatch',
          runId: running,
        });
        // Scopes only decide whether input joins the run: a persist does not.
        const persisted = serverB.agent.sendMessage('note: scoped', {
          ...target,
          scopes: ['org:acme'],
          ifActive: { behavior: 'persist' },
        });
        expect(await persisted.accepted).toEqual({ action: 'persist' });
        await persisted.persisted;
        expect(await store.listPendingSignals({ threadId: thread })).toEqual([]);

        toolReleased.release();
        expect((await firstDone).text).toBe('Order A-1 has shipped.');
        await expect
          .poll(() => store.getThreadExecution({ threadId: thread, resourceId: resource }))
          .toEqual({ status: 'found', current: { kind: 'idle' } });
        // Input naming the run that ended starts nothing on the idle conversation.
        expect(await serverB.agent.sendMessage('also: late', { ...target, runId: running }).accepted).toEqual({
          action: 'blocked',
          reason: 'thread-blocked',
          runId: running,
        });
        expect(await store.getThreadExecution({ threadId: thread, resourceId: resource })).toEqual({
          status: 'found',
          current: { kind: 'idle' },
        });
      } finally {
        toolReleased.release();
        await firstDone.catch(() => {});
      }
    }, 30_000);

    it("a reply whose release can't reach storage is never answered for: the next message starts its own turn", async () => {
      // Technical: the ended run's thread record and saved state stay behind; a sender retires them before routing.
      const { serverA, serverB, memory } = await twoServers();
      const thread = randomUUID();
      const resource = randomUUID();
      const opts = { memory: { thread, resource }, maxSteps: 3 };
      const store = (await memory.storage.getStore('memory'))!;
      const workflows = (await serverA.mastra.getStorage().getStore('workflows'))!;
      const transition = store.transitionThreadExecution.bind(store);
      store.transitionThreadExecution = async input => {
        if (input.next === null) throw new Error('connection reset');
        return transition(input);
      };
      let endedRunId: string;
      try {
        const first = await serverA.agent.stream('second: hello', opts);
        endedRunId = ('runId' in first ? first.runId : (first as any).output.runId) as string;
        expect((await drain(first)).text).toBe('You are welcome.');
        // The close is retried, then given up on.
        await new Promise(resolve => setTimeout(resolve, 1_600));
      } finally {
        store.transitionThreadExecution = transition;
      }
      expect(await store.getThreadExecution({ threadId: thread, resourceId: resource })).toMatchObject({
        current: { kind: 'managed', execution: { runId: endedRunId!, state: 'active' } },
      });

      const sent = serverB.agent.sendMessage('second: are you there?', { resourceId: resource, threadId: thread });
      const accepted = await sent.accepted;
      expect(accepted.action).toBe('wake');
      expect((await drain((accepted as any).output)).text).toBe('You are welcome.');
      expect(
        await workflows.loadWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId: endedRunId! }),
      ).toBeNull();
    }, 30_000);

    it("an input processor on the waiting server reads history only after the other server's reply", async () => {
      // Contention during async input processors: they run after admission, never against the previous turn.
      const seen: string[] = [];
      let logRef: string[] = [];
      const recorder: Processor = {
        id: 'history-recorder',
        processInput: async ({ messages }) => {
          const text = JSON.stringify(messages);
          if (text.includes('second:')) {
            seen.push(`processor:second after ${logRef.at(-1)}`);
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          return messages;
        },
      };
      const { serverA, serverB, log, toolEntered, toolReleased } = await twoServers({ inputProcessors: [recorder] });
      logRef = log;
      const opts = { memory: { thread: randomUUID(), resource: randomUUID() }, maxSteps: 3 };
      const firstDone = serverA.agent.stream('first: where is my order?', opts).then(drain);
      try {
        await toolEntered.promise;
        const second = serverB.agent.stream('second: thanks!', opts);
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(seen).toEqual([]);
        toolReleased.release();
        await firstDone;
        expect((await drain(await second)).text).toBe('You are welcome.');
        expect(seen).toEqual(['processor:second after tool-done:A-1']);
      } finally {
        toolReleased.release();
        await firstDone.catch(() => {});
      }
    }, 30_000);

    it('a caller that gives up while waiting leaves no trace and does not block later turns', async () => {
      const { serverA, serverB, memory, toolEntered, toolReleased } = await twoServers();
      const thread = randomUUID();
      const resource = randomUUID();
      const opts = { memory: { thread, resource }, maxSteps: 3 };
      const firstDone = serverA.agent.stream('first: where is my order?', opts).then(drain);
      try {
        await toolEntered.promise;
        const controller = new AbortController();
        const abandoned = serverB.agent.stream('second: never mind', { ...opts, abortSignal: controller.signal });
        setTimeout(() => controller.abort(new Error('client disconnected')), 80);
        await expect(abandoned).rejects.toThrow('client disconnected');

        toolReleased.release();
        await firstDone;
        const next = await drain(await serverB.agent.stream('second: thanks!', opts));
        expect(next.text).toBe('You are welcome.');
        const store = (await memory.storage.getStore('memory'))!;
        const { messages } = await store.listMessages({ threadId: thread, perPage: false });
        expect(JSON.stringify(messages)).not.toContain('never mind');
        expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
      } finally {
        toolReleased.release();
        await firstDone.catch(() => {});
      }
    }, 30_000);

    it('a reply that fails gives the conversation back to the next message', async () => {
      const { serverA, serverB, memory } = await twoServers();
      const thread = randomUUID();
      const resource = randomUUID();
      const opts = { memory: { thread, resource }, maxSteps: 3, modelSettings: { maxRetries: 0 } };
      const failed = await drain(await serverA.agent.stream('provider down: hello?', opts));
      expect(failed.types).toContain('error');
      const store = (await memory.storage.getStore('memory'))!;
      await expect
        .poll(() => store.getThreadExecution({ threadId: thread, resourceId: resource }))
        .toEqual({
          status: 'found',
          current: { kind: 'idle' },
        });
      expect((await drain(await serverB.agent.stream('second: thanks!', opts))).text).toBe('You are welcome.');
    }, 30_000);

    it('a reply whose input processor fails gives the conversation back to the next message', async () => {
      // Setup failure after admission: the turn is rejected before it runs and the thread is released at once.
      const guard: Processor = {
        id: 'guard',
        processInput: async ({ messages }) => {
          if (JSON.stringify(messages).includes('explode')) throw new Error('guard crashed');
          return messages;
        },
      };
      const { serverA, serverB, memory } = await twoServers({ inputProcessors: [guard] });
      const thread = randomUUID();
      const resource = randomUUID();
      const opts = { memory: { thread, resource }, maxSteps: 3 };
      await expect(serverA.agent.stream('explode', opts)).rejects.toThrow();
      const store = (await memory.storage.getStore('memory'))!;
      expect(await store.getThreadExecution({ threadId: thread, resourceId: resource })).toEqual({
        status: 'found',
        current: { kind: 'idle' },
      });
      expect((await drain(await serverB.agent.stream('second: thanks!', opts))).text).toBe('You are welcome.');
      const { messages } = await store.listMessages({ threadId: thread, perPage: false });
      expect(JSON.stringify(messages)).not.toContain('explode');
    }, 30_000);

    it('without the opt-in, runs never record a thread execution', async () => {
      const llm = getMock();
      const entered = gate();
      const release = gate();
      const wait = createTool({
        id: 'wait',
        description: 'Wait.',
        inputSchema: z.object({}),
        execute: async () => {
          entered.release();
          await release.promise;
          return { ok: true };
        },
      });
      llm.on(
        { endpoint: 'chat', predicate: body => !(body as ChatRequest).messages?.some(m => m.role === 'tool') },
        { toolCalls: [{ id: 'call_wait', name: 'wait', arguments: {} }] },
      );
      llm.on({ endpoint: 'chat' }, { content: 'done' });
      const memory = new MockMemory({ options: { lastMessages: 20 } });
      const { agent } = await createSharedAgent(llm, { engine, memory, tools: { wait } });
      const thread = randomUUID();
      const resource = randomUUID();
      const run = drain(await agent.stream('hello', { memory: { thread, resource }, maxSteps: 3 }));
      try {
        await entered.promise;
        const store = (await memory.storage.getStore('memory'))!;
        const lookup = await store.getThreadExecution({ threadId: thread, resourceId: resource });
        expect(lookup.status === 'found' && lookup.current.kind).not.toBe('managed');
      } finally {
        release.release();
        await run;
      }
    }, 30_000);

    it('a conversation whose server died before starting its reply is answered by another server', async () => {
      // Crash before dispatch: the dead server was admitted and saved nothing else. Its claim lapsed.
      const { serverB, memory } = await twoServers();
      const thread = randomUUID();
      const resource = randomUUID();
      const store = (await memory.storage.getStore('memory'))!;
      await store.saveThread({
        thread: { id: thread, resourceId: resource, title: '', createdAt: new Date(), updatedAt: new Date() },
      });
      const workflows = (await serverB.mastra.getStorage().getStore('workflows'))!;
      const claim = await workflows.claimRunOwnership({ runId: 'dead-run', ownerId: 'dead-server', leaseMs: 1 });
      expect(claim.acquired).toBe(true);
      const dead = {
        runId: 'dead-run',
        agentId: serverB.agent.id,
        generation: claim.record!.generation,
        ownerId: 'dead-server',
        state: 'active' as const,
      };
      await store.raiseRunFence({ runId: 'dead-run', generation: dead.generation, ownerId: dead.ownerId });
      await store.transitionThreadExecution({ threadId: thread, resourceId: resource, expected: null, next: dead });
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(
        await workflows.loadWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId: 'dead-run' }),
      ).toBeNull();

      const reply = await drain(
        await serverB.agent.stream('second: thanks!', { memory: { thread, resource }, maxSteps: 3 }),
      );
      expect(reply.text).toBe('You are welcome.');
      await expect
        .poll(() => store.getThreadExecution({ threadId: thread, resourceId: resource }))
        .toEqual({ status: 'found', current: { kind: 'idle' } });
    }, 30_000);

    it('two customers starting the same new conversation id at once: one owns it, the other is refused', async () => {
      // Concurrent first create: neither caller overwrites the thread the other created.
      const { serverA, serverB, memory } = await twoServers();
      const thread = randomUUID();
      const owners = [randomUUID(), randomUUID()];
      const results = await Promise.allSettled([
        serverA.agent
          .stream('second: from A', {
            memory: { thread: { id: thread, title: 'A' }, resource: owners[0]! },
            maxSteps: 3,
          })
          .then(drain),
        serverB.agent
          .stream('second: from B', {
            memory: { thread: { id: thread, title: 'B' }, resource: owners[1]! },
            maxSteps: 3,
          })
          .then(drain),
      ]);
      const won = results.findIndex(result => result.status === 'fulfilled');
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect((results[1 - won] as PromiseRejectedResult).reason).toMatchObject({
        id: 'AGENT_MEMORY_THREAD_RESOURCE_MISMATCH',
      });
      const store = (await memory.storage.getStore('memory'))!;
      const stored = await store.getThreadById({ threadId: thread });
      expect(stored).toMatchObject({ resourceId: owners[won], title: won === 0 ? 'A' : 'B' });
      const { messages } = await store.listMessages({ threadId: thread, perPage: false });
      expect(JSON.stringify(messages)).not.toContain(won === 0 ? 'from B' : 'from A');
    }, 30_000);

    it('a waiting message is stopped by an abort of its run, and by its server shutting down', async () => {
      const { serverA, serverB, memory, toolEntered, toolReleased } = await twoServers();
      const thread = randomUUID();
      const resource = randomUUID();
      const opts = { memory: { thread, resource }, maxSteps: 3 };
      const firstDone = serverA.agent.stream('first: where is my order?', opts).then(drain);
      try {
        await toolEntered.promise;
        const aborted = serverB.agent.stream('second: abort me', { ...opts, runId: 'waiting-run' });
        setTimeout(() => serverB.agent.abortRunStream('waiting-run'), 60);
        await expect(aborted).rejects.toMatchObject({ id: 'AGENT_THREAD_ADMISSION_ABORTED' });

        const stopped = serverB.agent.stream('second: shut down', opts);
        setTimeout(() => void serverB.mastra.shutdown(), 60);
        await expect(stopped).rejects.toThrow();

        toolReleased.release();
        expect((await firstDone).text).toBe('Order A-1 has shipped.');
        const store = (await memory.storage.getStore('memory'))!;
        const { messages } = await store.listMessages({ threadId: thread, perPage: false });
        expect(JSON.stringify(messages)).not.toContain('abort me');
        expect(JSON.stringify(messages)).not.toContain('shut down');
      } finally {
        toolReleased.release();
        await firstDone.catch(() => {});
      }
    }, 30_000);
  },
  { skip: ['normal', 'fs', 'inngest'] },
);
