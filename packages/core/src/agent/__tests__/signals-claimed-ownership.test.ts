import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { EventEmitterPubSub } from '../../events/event-emitter';
import type { EventCallback } from '../../events/types';
import { MockMemory } from '../../memory/mock';
import {
  MASTRA_AUTH_TOKEN_KEY,
  MASTRA_RESOURCE_ID_KEY,
  MASTRA_THREAD_ID_KEY,
  MASTRA_VERSIONS_KEY,
  RequestContext,
} from '../../request-context';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import type { AgentExecutionOptions } from '../agent.types';
import { AgentThreadStreamRuntime, agentThreadStreamRuntime } from '../thread-stream-runtime';
import { itOnLease } from './on-thread-lease';
import {
  createTextStreamModel,
  createBlockingFirstTextStreamModel,
  nextTick,
  RetainedAsyncCallbackPubSub,
  ControlledLeasePubSub,
  HangingUnsubscribePubSub,
  DroppingAcceptanceReplyPubSub,
  readNextRunWithParts,
  waitForCondition,
  withTimeout,
} from './signals-test-utils';

describe('Agent signals: claimed thread ownership', () => {
  beforeEach(() => {
    agentThreadStreamRuntime.resetForTests();
  });

  it('starts an idle thread run without cross-agent owner discovery when a user-message signal is sent', async () => {
    const pubsub = new ControlledLeasePubSub();
    const agent = new Agent({
      id: 'idle-signal-agent',
      name: 'Idle Signal Agent',
      instructions: 'Test',
      model: createTextStreamModel('signal response'),
      pubsub,
    });

    const subscription = await agent.subscribeToThread({
      threadId: 'idle-thread',
      resourceId: 'idle-user',
    });
    const nextRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());

    const signalResult = await agent.sendSignal(
      { type: 'user-message', contents: 'Hello from signal' },
      {
        resourceId: 'idle-user',
        threadId: 'idle-thread',
        ifIdle: { streamOptions: { memory: { resource: 'idle-user', thread: 'idle-thread' } } },
      },
    );

    const subscribedRun = await nextRun;
    await expect(signalResult.accepted).resolves.toMatchObject({ action: 'wake', runId: subscribedRun.value.runId });
    expect(pubsub.publishedData.some(data => data?.type === 'thread-owner-discovery')).toBe(false);
    expect(signalResult.signal.id).toBeDefined();
    expect(signalResult.signal.acceptedAt).toBeInstanceOf(Date);
    expect(subscribedRun.value.text).toBe('signal response');
    const signalPart = subscribedRun.value.parts.find((part: any) => part.type === 'data-user-message');
    expect(signalPart?.data).toMatchObject({
      id: signalResult.signal.id,
      contents: 'Hello from signal',
      acceptedAt: signalResult.signal.acceptedAt?.toISOString(),
    });
    expect(signalPart?.data.createdAt).toBeDefined();
    expect(signalPart?.transient).toBe(true);

    subscription.unsubscribe();
  });

  it('wakes idle threads through the registered thread-runtime agent instead of the wrapped agent', async () => {
    // Durable wrappers that are not Agent subclasses (the Inngest Proxy) forward
    // sendSignal() to the wrapped agent. The runtime must still start the idle
    // run on the wrapper so the woken turn takes the durable path.
    const pubsub = new EventEmitterPubSub();
    const agent = new Agent({
      id: 'runtime-agent-wrapper',
      name: 'Runtime Agent Wrapper',
      instructions: 'Test',
      model: createTextStreamModel('wrapped response'),
      pubsub,
    });
    const wrapper = {
      id: agent.id,
      stream: vi.fn((...args: Parameters<Agent['stream']>) => agent.stream(...args)),
    };
    agent.__setThreadRuntimeAgent(wrapper as unknown as Agent<any, any, any, any>);

    const signalResult = await agent.sendSignal(
      { type: 'user-message', contents: 'Hello through the wrapper' },
      {
        resourceId: 'wrapper-user',
        threadId: 'wrapper-thread',
        ifIdle: { streamOptions: { memory: { resource: 'wrapper-user', thread: 'wrapper-thread' } } },
      },
    );

    const accepted = await signalResult.accepted;
    expect(accepted).toMatchObject({ action: 'wake' });
    if (accepted.action !== 'wake') throw new Error('Expected signal wake');
    expect(await accepted.output.text).toBe('wrapped response');
    expect(wrapper.stream).toHaveBeenCalledTimes(1);
    expect(wrapper.stream.mock.calls[0]?.[0]).toBe(signalResult.signal);
    expect(wrapper.stream.mock.calls[0]?.[1]).toMatchObject({ untilIdle: true, runId: accepted.runId });
  });

  it('wakes the claimed owner when the current runtime owns the thread claim', async () => {
    const pubsub = new EventEmitterPubSub();
    const agent = new Agent({
      id: 'local-owner-agent',
      name: 'Local Owner Agent',
      instructions: 'Test',
      model: createTextStreamModel('local owner response'),
      pubsub,
    });

    const subscription = await agent.subscribeToThread({
      resourceId: 'local-owner-user',
      threadId: 'local-owner-thread',
    });
    const nextRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
    const claim = await agent.claimThreadOwnership({
      resourceId: 'local-owner-user',
      threadId: 'local-owner-thread',
      streamOptions: { memory: { resource: 'local-owner-user', thread: 'local-owner-thread' } },
    });
    expect(claim.claimed).toBe(true);

    const signalResult = await agent.sendSignal(
      { type: 'user-message', contents: 'wake local owner' },
      {
        resourceId: 'local-owner-user',
        threadId: 'local-owner-thread',
        ifIdle: {
          behavior: 'wake',
          streamOptions: { memory: { resource: 'local-owner-user', thread: 'local-owner-thread' } },
        },
      },
    );

    const subscribedRun = await withTimeout(nextRun, 'Timed out waiting for local owner run');
    // The claimed owner ran the turn in this process, so this is a `wake`, not a
    // `deliver`: `deliver` means no run started locally and the signal joined a
    // run that was already in flight.
    await expect(signalResult.accepted).resolves.toMatchObject({ action: 'wake', runId: subscribedRun.value.runId });
    expect(subscribedRun.value.text).toBe('local owner response');

    claim.unsubscribe();
    subscription.unsubscribe();
  });

  it('honors the incoming request context when waking a locally claimed thread owner', async () => {
    // A claimed owner's stream options belong to whichever run claimed the
    // thread, so they do not carry the context of every later wake. A wake that
    // brings its own request context — a dispatcher starting a turn on behalf of
    // an authenticated caller — has to have it applied to the woken run, or the
    // run starts anonymously and downstream resolution rejects the caller.
    const pubsub = new EventEmitterPubSub();
    const runtime = new AgentThreadStreamRuntime();
    const ownerAgent = {
      id: 'context-owner',
      stream: vi.fn(async () => ({})),
    } as unknown as Agent;
    const senderAgent = new Agent({
      id: 'context-sender',
      name: 'Context Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const claim = await runtime.claimThreadOwnership(
      ownerAgent,
      {
        resourceId: 'context-user',
        threadId: 'context-thread',
        streamOptions: { memory: { resource: 'context-user', thread: 'context-thread' } },
      },
      pubsub,
    );
    expect(claim.claimed).toBe(true);
    const requestContext = new RequestContext();
    requestContext.set('caller', { organizationId: 'context-org' });

    const signalResult = runtime.sendSignal(
      senderAgent,
      { type: 'user-message', contents: 'wake with context' },
      {
        resourceId: 'context-user',
        threadId: 'context-thread',
        ifIdle: {
          behavior: 'wake',
          requireClaimedOwner: true,
          streamOptions: { requestContext },
        },
      },
      pubsub,
    );

    const accepted = await signalResult.accepted;
    expect(accepted).toMatchObject({ action: 'wake' });
    if (accepted.action !== 'wake') throw new Error('Expected signal wake');
    expect(accepted.output).toBeDefined();
    expect(ownerAgent.stream).toHaveBeenCalledTimes(1);
    expect(ownerAgent.stream.mock.calls[0]?.[1]).toMatchObject({ requestContext });
    // Options the claim itself contributed must survive the merge.
    expect(ownerAgent.stream.mock.calls[0]?.[1]?.memory).toEqual({
      resource: 'context-user',
      thread: 'context-thread',
    });

    claim.unsubscribe();
  });

  it('routes idle signals to the claimed thread owner runtime', async () => {
    const pubsub = new EventEmitterPubSub();
    const ownerRuntime = agentThreadStreamRuntime;
    const senderRuntime = new AgentThreadStreamRuntime();
    const ownerAgent = new Agent({
      id: 'owner-agent',
      name: 'Owner Agent',
      instructions: 'Test',
      model: createTextStreamModel('owner response'),
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'owner-sender',
      name: 'Owner Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });

    const subscription = await ownerRuntime.subscribeToThread(
      ownerAgent,
      {
        resourceId: 'owner-user',
        threadId: 'owner-thread',
      },
      pubsub,
    );
    const nextRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
    const claim = await ownerRuntime.claimThreadOwnership(
      ownerAgent,
      {
        resourceId: 'owner-user',
        threadId: 'owner-thread',
        streamOptions: { memory: { resource: 'owner-user', thread: 'owner-thread' } },
      },
      pubsub,
    );
    expect(claim.claimed).toBe(true);

    const signalResult = senderRuntime.sendSignal(
      senderAgent,
      { type: 'user-message', contents: 'wake the owner' },
      {
        resourceId: 'owner-user',
        threadId: 'owner-thread',
        ifIdle: { behavior: 'wake', requireClaimedOwner: true },
      },
      pubsub,
    );

    await expect(signalResult.accepted).resolves.toMatchObject({ action: 'deliver' });
    const subscribedRun = await nextRun;
    expect(subscribedRun.value.text).toBe('owner response');

    claim.unsubscribe();
    subscription.unsubscribe();
  });

  it('routes concurrent idle signals that arrive during claimed-owner discovery', async () => {
    const pubsub = new ControlledLeasePubSub();
    const ownerRuntime = agentThreadStreamRuntime;
    const senderRuntime = new AgentThreadStreamRuntime();
    const ownerAgent = new Agent({
      id: 'concurrent-discovery-owner',
      name: 'Concurrent Discovery Owner',
      instructions: 'Test',
      model: createTextStreamModel('concurrent owner response'),
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'concurrent-discovery-sender',
      name: 'Concurrent Discovery Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const subscription = await ownerRuntime.subscribeToThread(
      ownerAgent,
      { resourceId: 'concurrent-discovery-user', threadId: 'concurrent-discovery-thread' },
      pubsub,
    );
    const iterator = subscription.stream[Symbol.asyncIterator]();
    const firstRun = readNextRunWithParts(iterator);
    const claim = await ownerRuntime.claimThreadOwnership(
      ownerAgent,
      { resourceId: 'concurrent-discovery-user', threadId: 'concurrent-discovery-thread' },
      pubsub,
    );

    try {
      const firstSignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'first concurrent signal' },
        {
          resourceId: 'concurrent-discovery-user',
          threadId: 'concurrent-discovery-thread',
          ifIdle: { behavior: 'wake', requireClaimedOwner: true },
        },
        pubsub,
      );
      const secondSignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'second concurrent signal' },
        {
          resourceId: 'concurrent-discovery-user',
          threadId: 'concurrent-discovery-thread',
          ifIdle: { behavior: 'wake' },
        },
        pubsub,
      );

      await expect(Promise.all([firstSignal.accepted, secondSignal.accepted])).resolves.toEqual([
        expect.objectContaining({ action: 'deliver' }),
        expect.objectContaining({ action: 'deliver' }),
      ]);
      const deliveredRuns = [
        await firstRun,
        await withTimeout(readNextRunWithParts(iterator), 'Timed out waiting for concurrent owner run'),
      ];
      expect(deliveredRuns.map(run => run.value.text)).toEqual([
        'concurrent owner response',
        'concurrent owner response',
      ]);
      expect(
        deliveredRuns.map(run => run.value.parts.find((part: any) => part.type === 'data-user-message')?.data.contents),
      ).toEqual(expect.arrayContaining(['first concurrent signal', 'second concurrent signal']));
    } finally {
      claim.unsubscribe();
      subscription.unsubscribe();
    }
  });

  describe('caller request context on a claimed owner in another process', () => {
    // An agent whose model resolves from request context (a tenant key here) can only run when the
    // woken run sees the caller's context. A claimed owner in another process used to start the run
    // with its own context only, so the model threw and the caller got no reply.
    function createTenantOwner(id: string, pubsub: ControlledLeasePubSub) {
      const seen: RequestContext[] = [];
      const memory = new MockMemory();
      const agent = new Agent({
        id,
        name: id,
        instructions: 'Test',
        memory,
        pubsub,
        model: ({ requestContext }) => {
          seen.push(requestContext);
          const tenant = requestContext.get('tenant');
          if (!tenant) throw new Error('tenant missing from request context');
          return createTextStreamModel(`report for ${tenant}`);
        },
      });
      return { agent, memory, seen };
    }

    function callerContext(tenant: string) {
      const requestContext = new RequestContext();
      requestContext.set('tenant', tenant);
      requestContext.setRaw(MASTRA_AUTH_TOKEN_KEY, 'sender-token');
      requestContext.setRaw(MASTRA_VERSIONS_KEY, { agents: { other: { versionId: 'v1' } } });
      requestContext.setRaw('MastraMemory', { thread: { id: 'other-thread' } });
      requestContext.setRaw('mastra__user', { id: 'sender-user' });
      requestContext.setRaw('mastra__userRoles', ['admin']);
      requestContext.setRaw('onDone', () => {});
      return requestContext;
    }

    it('runs the woken turn with the caller tenant and saves the reply', async () => {
      const pubsub = new ControlledLeasePubSub();
      const ownerRuntime = agentThreadStreamRuntime;
      const senderRuntime = new AgentThreadStreamRuntime();
      const owner = createTenantOwner('tenant-owner', pubsub);
      const senderAgent = new Agent({
        id: 'tenant-sender',
        name: 'Tenant Sender',
        instructions: 'Test',
        model: createTextStreamModel('sender response'),
        pubsub,
      });
      const ids = { resourceId: 'tenant-user', threadId: 'tenant-thread' };
      const subscription = await ownerRuntime.subscribeToThread(owner.agent, ids, pubsub);
      const nextRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
      const ownerContext = new RequestContext();
      ownerContext.setRaw(MASTRA_AUTH_TOKEN_KEY, 'owner-token');
      const claim = await ownerRuntime.claimThreadOwnership(
        owner.agent,
        {
          ...ids,
          streamOptions: { memory: { resource: ids.resourceId, thread: ids.threadId }, requestContext: ownerContext },
        },
        pubsub,
      );
      expect(claim.claimed).toBe(true);

      try {
        const signalResult = senderRuntime.sendSignal(
          senderAgent,
          { type: 'user-message', contents: 'how did the export go?' },
          {
            ...ids,
            ifIdle: {
              behavior: 'wake',
              requireClaimedOwner: true,
              streamOptions: { requestContext: callerContext('acme') },
            },
          },
          pubsub,
        );

        await expect(signalResult.accepted).resolves.toMatchObject({ action: 'deliver' });
        const run = await withTimeout(nextRun, 'Timed out waiting for the claimed owner run');
        expect(run.value.text).toBe('report for acme');

        // Only JSON-safe caller values cross: no token, versions, live memory or functions.
        const request = pubsub.publishedData.find(data => data?.type === 'idle-signal-enqueued');
        expect(request.requestContextEntries).toEqual({ tenant: 'acme' });
        // The run keeps the owner's token; the sender's never reaches it.
        expect(owner.seen.at(-1)?.getRaw(MASTRA_AUTH_TOKEN_KEY)).toBe('owner-token');

        const { messages } = await owner.memory.recall({ ...ids });
        expect(JSON.stringify(messages.filter(message => message.role === 'assistant'))).toContain('report for acme');
      } finally {
        claim.unsubscribe();
        subscription.unsubscribe();
      }
    });

    it('sends the input form of a context a tool schema transformed', async () => {
      // A tool's requestContextSchema hands its execute transformed values, keeping the caller's
      // input form behind them. The owner validates the input form, so that's what must cross.
      let toolContext: RequestContext | undefined;
      const tool = createTool({
        id: 'tenant-tool',
        description: 'Reads the tenant',
        inputSchema: z.object({}),
        requestContextSchema: z.object({ tenant: z.string().transform(tenant => ({ name: tenant })) }),
        execute: async (_input, context) => {
          toolContext = context.requestContext;
          return {};
        },
      });
      await tool.execute!({}, { requestContext: new RequestContext([['tenant', 'acme']]) } as any);
      expect(toolContext?.get('tenant')).toEqual({ name: 'acme' });

      const pubsub = new ControlledLeasePubSub();
      const ownerRuntime = agentThreadStreamRuntime;
      const senderRuntime = new AgentThreadStreamRuntime();
      const owner = createTenantOwner('transformed-tenant-owner', pubsub);
      const senderAgent = new Agent({
        id: 'transformed-tenant-sender',
        name: 'Transformed Tenant Sender',
        instructions: 'Test',
        model: createTextStreamModel('sender response'),
        pubsub,
      });
      const ids = { resourceId: 'transformed-tenant-user', threadId: 'transformed-tenant-thread' };
      const subscription = await ownerRuntime.subscribeToThread(owner.agent, ids, pubsub);
      const nextRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
      const claim = await ownerRuntime.claimThreadOwnership(
        owner.agent,
        { ...ids, streamOptions: { memory: { resource: ids.resourceId, thread: ids.threadId } } },
        pubsub,
      );

      try {
        const signalResult = senderRuntime.sendSignal(
          senderAgent,
          { type: 'user-message', contents: 'how did the export go?' },
          {
            ...ids,
            ifIdle: { behavior: 'wake', requireClaimedOwner: true, streamOptions: { requestContext: toolContext } },
          },
          pubsub,
        );

        await expect(signalResult.accepted).resolves.toMatchObject({ action: 'deliver' });
        const run = await withTimeout(nextRun, 'Timed out waiting for the claimed owner run');
        expect(run.value.text).toBe('report for acme');
        const request = pubsub.publishedData.find(data => data?.type === 'idle-signal-enqueued');
        expect(request.requestContextEntries).toEqual({ tenant: 'acme' });
      } finally {
        claim.unsubscribe();
        subscription.unsubscribe();
      }
    });

    it('runs a plain wake that arrives during owner discovery with its own caller tenant', async () => {
      // A wake without requireClaimedOwner (the background-task finish report) that lands while a
      // discovery is in flight is handed to the same remote owner.
      let releaseSecondRequest!: () => void;
      const secondRequestReleased = new Promise<void>(resolve => (releaseSecondRequest = resolve));
      class HeldSecondRequestPubSub extends ControlledLeasePubSub {
        override async publish(topic: string, event: any): Promise<void> {
          // The plain wake may join the first run when it reaches the owner while that run is in flight, and
          // then runs as that run's caller. Hold its request until the first run ends so it starts its own.
          if (
            event.data?.type === 'idle-signal-enqueued' &&
            JSON.stringify(event.data.signal).includes('task finished')
          ) {
            await secondRequestReleased;
          }
          return super.publish(topic, event);
        }
      }
      const pubsub = new HeldSecondRequestPubSub();
      const ownerRuntime = agentThreadStreamRuntime;
      const senderRuntime = new AgentThreadStreamRuntime();
      const owner = createTenantOwner('discovery-tenant-owner', pubsub);
      const senderAgent = new Agent({
        id: 'discovery-tenant-sender',
        name: 'Discovery Tenant Sender',
        instructions: 'Test',
        model: createTextStreamModel('sender response'),
        pubsub,
      });
      const ids = { resourceId: 'discovery-tenant-user', threadId: 'discovery-tenant-thread' };
      const subscription = await ownerRuntime.subscribeToThread(owner.agent, ids, pubsub);
      const iterator = subscription.stream[Symbol.asyncIterator]();
      const firstRun = readNextRunWithParts(iterator);
      const claim = await ownerRuntime.claimThreadOwnership(
        owner.agent,
        { ...ids, streamOptions: { memory: { resource: ids.resourceId, thread: ids.threadId } } },
        pubsub,
      );

      try {
        const first = senderRuntime.sendSignal(
          senderAgent,
          { type: 'user-message', contents: 'first' },
          {
            ...ids,
            ifIdle: {
              behavior: 'wake',
              requireClaimedOwner: true,
              streamOptions: { requestContext: callerContext('acme') },
            },
          },
          pubsub,
        );
        const second = senderRuntime.sendSignal(
          senderAgent,
          { type: 'notification', tagName: 'background-task', contents: 'task finished' },
          { ...ids, ifIdle: { behavior: 'wake', streamOptions: { requestContext: callerContext('globex') } } },
          pubsub,
        );

        await expect(first.accepted).resolves.toEqual(expect.objectContaining({ action: 'deliver' }));
        const runs = [await withTimeout(firstRun, 'Timed out waiting for the first owner run')];
        releaseSecondRequest();
        await expect(second.accepted).resolves.toEqual(expect.objectContaining({ action: 'deliver' }));
        runs.push(await withTimeout(readNextRunWithParts(iterator), 'Timed out waiting for the second owner run'));
        expect(runs.map(run => run.value.text)).toEqual(['report for acme', 'report for globex']);
      } finally {
        releaseSecondRequest();
        claim.unsubscribe();
        subscription.unsubscribe();
      }
    });
  });

  describe("a claimed owner keeps its own session identity from the caller's request context", () => {
    // A caller running on another thread (an AgentController session, a sub-agent) carries that thread
    // and resource in its request context. Agent reads those keys before `memory.thread`, so a wake
    // that brought them along ran on the caller's thread instead of the owner's, and saved there.
    const ids = { resourceId: 'owner-user', threadId: 'owner-thread' };
    const callerIds = { resourceId: 'caller-user', threadId: 'caller-thread' };

    function createOwner(id: string, pubsub: ControlledLeasePubSub) {
      const seen: RequestContext[] = [];
      const memory = new MockMemory();
      const agent = new Agent({
        id,
        name: id,
        instructions: 'Test',
        memory,
        pubsub,
        model: ({ requestContext }) => {
          seen.push(requestContext);
          return createTextStreamModel(`report for ${requestContext.get('tenant')}`);
        },
      });
      return { agent, memory, seen };
    }

    function callerContext(token?: string) {
      const requestContext = new RequestContext();
      requestContext.set('tenant', 'acme');
      requestContext.setRaw(MASTRA_THREAD_ID_KEY, callerIds.threadId);
      requestContext.setRaw(MASTRA_RESOURCE_ID_KEY, callerIds.resourceId);
      if (token) {
        // The signed-in identity the server auth middleware writes next to the token.
        requestContext.setRaw(MASTRA_AUTH_TOKEN_KEY, token);
        requestContext.setRaw('mastra__user', { id: 'sender-user' });
        requestContext.setRaw('mastra__userRoles', ['admin']);
        requestContext.setRaw('mastra__userPermissions', ['billing:write']);
      }
      return requestContext;
    }

    function identity(context: RequestContext | undefined) {
      return {
        token: context?.getRaw(MASTRA_AUTH_TOKEN_KEY),
        user: context?.getRaw('mastra__user'),
        roles: context?.getRaw('mastra__userRoles'),
        permissions: context?.getRaw('mastra__userPermissions'),
      };
    }

    async function wakeClaimedOwner({
      remote,
      ownerToken,
      callerToken,
    }: {
      remote: boolean;
      ownerToken?: string;
      callerToken?: string;
    }) {
      const pubsub = new ControlledLeasePubSub();
      const ownerRuntime = agentThreadStreamRuntime;
      const senderRuntime = remote ? new AgentThreadStreamRuntime() : ownerRuntime;
      const owner = createOwner(remote ? 'remote-identity-owner' : 'local-identity-owner', pubsub);
      const senderAgent = new Agent({
        id: 'identity-sender',
        name: 'Identity Sender',
        instructions: 'Test',
        model: createTextStreamModel('sender response'),
        pubsub,
      });
      const subscription = await ownerRuntime.subscribeToThread(owner.agent, ids, pubsub);
      const nextRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
      const ownerContext = new RequestContext();
      if (ownerToken) {
        ownerContext.setRaw(MASTRA_AUTH_TOKEN_KEY, ownerToken);
        ownerContext.setRaw('mastra__user', { id: 'owner-user' });
        ownerContext.setRaw('mastra__userRoles', ['viewer']);
      }
      const claim = await ownerRuntime.claimThreadOwnership(
        owner.agent,
        {
          ...ids,
          streamOptions: { memory: { resource: ids.resourceId, thread: ids.threadId }, requestContext: ownerContext },
        },
        pubsub,
      );
      expect(claim.claimed).toBe(true);
      try {
        const signalResult = senderRuntime.sendSignal(
          senderAgent,
          { type: 'user-message', contents: 'how did the export go?' },
          {
            ...ids,
            ifIdle: {
              behavior: 'wake',
              requireClaimedOwner: true,
              streamOptions: { requestContext: callerContext(callerToken) },
            },
          },
          pubsub,
        );
        await signalResult.accepted;
        const run = await withTimeout(nextRun, 'Timed out waiting for the claimed owner run');
        return { owner, run };
      } finally {
        claim.unsubscribe();
        subscription.unsubscribe();
      }
    }

    async function assistantText(memory: MockMemory, target: { resourceId: string; threadId: string }) {
      const { messages } = await memory.recall(target);
      return JSON.stringify(messages.filter(message => message.role === 'assistant'));
    }

    for (const remote of [false, true]) {
      it(`runs and saves on the owner's thread when the owner is ${remote ? 'in another process' : 'local'}`, async () => {
        const { owner, run } = await wakeClaimedOwner({ remote });
        expect(run.value.text).toBe('report for acme');

        const context = owner.seen.at(-1)!;
        expect(context.getRaw(MASTRA_THREAD_ID_KEY)).toBeUndefined();
        expect(context.getRaw(MASTRA_RESOURCE_ID_KEY)).toBeUndefined();
        expect(await assistantText(owner.memory, ids)).toContain('report for acme');
        expect(await assistantText(owner.memory, callerIds)).not.toContain('report for acme');
      });
    }

    it("keeps a local owner's own auth token and signed-in user over the caller's", async () => {
      const { owner } = await wakeClaimedOwner({
        remote: false,
        ownerToken: 'owner-token',
        callerToken: 'sender-token',
      });
      // The owner's whole identity replaces the caller's, so a permission only the caller had is gone.
      expect(identity(owner.seen.at(-1))).toEqual({
        token: 'owner-token',
        user: { id: 'owner-user' },
        roles: ['viewer'],
        permissions: undefined,
      });
    });

    it("keeps the caller's auth token when a local owner has none", async () => {
      // A dispatcher waking a session for an authenticated caller: the owner has no token of its own.
      const { owner } = await wakeClaimedOwner({ remote: false, callerToken: 'sender-token' });
      // The caller's token and user stay together, never mixed with the owner's.
      expect(identity(owner.seen.at(-1))).toEqual({
        token: 'sender-token',
        user: { id: 'sender-user' },
        roles: ['admin'],
        permissions: ['billing:write'],
      });
    });
  });

  it('acknowledges remote claimed-owner delivery only after stream admission', async () => {
    const pubsub = new ControlledLeasePubSub();
    const ownerRuntime = new AgentThreadStreamRuntime();
    const senderRuntime = new AgentThreadStreamRuntime();
    let releaseAdmission!: () => void;
    let markAdmissionStarted!: () => void;
    const admissionGate = new Promise<void>(resolve => {
      releaseAdmission = resolve;
    });
    const admissionStarted = new Promise<void>(resolve => {
      markAdmissionStarted = resolve;
    });
    const ownerAgent = {
      id: 'admission-owner',
      stream: vi.fn(async () => {
        markAdmissionStarted();
        await admissionGate;
        return {};
      }),
    } as unknown as Agent;
    const senderAgent = new Agent({
      id: 'admission-sender',
      name: 'Admission Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const claim = await ownerRuntime.claimThreadOwnership(
      ownerAgent,
      { resourceId: 'admission-user', threadId: 'admission-thread' },
      pubsub,
    );

    const signalResult = senderRuntime.sendSignal(
      senderAgent,
      { type: 'user-message', contents: 'wait for admission' },
      {
        resourceId: 'admission-user',
        threadId: 'admission-thread',
        ifIdle: { behavior: 'wake', requireClaimedOwner: true },
      },
      pubsub,
    );
    let settled = false;
    void signalResult.accepted.finally(() => {
      settled = true;
    });

    await admissionStarted;
    await Promise.resolve();
    expect(settled).toBe(false);
    releaseAdmission();
    await expect(signalResult.accepted).resolves.toMatchObject({ action: 'deliver' });

    claim.unsubscribe();
  });

  it('delivers remote claimed-owner input into the busy owner run at its next model request', async () => {
    const pubsub = new ControlledLeasePubSub();
    // The owner agent runs on the process-wide runtime, as it does in a real process,
    // so its claim and its active run share one state.
    const ownerRuntime = agentThreadStreamRuntime;
    const senderRuntime = new AgentThreadStreamRuntime();
    let releaseFirst!: () => void;
    const firstFinished = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    const prompts: string[] = [];
    const model = new MockLanguageModelV2({
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        const call = prompts.length;
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({ type: 'text-start', id: `text-${call}` });
              controller.enqueue({ type: 'text-delta', id: `text-${call}`, delta: `answer ${call}. ` });
              controller.enqueue({ type: 'text-end', id: `text-${call}` });
              if (call === 1) await firstFinished;
              controller.enqueue({
                type: 'finish',
                finishReason: 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              });
              controller.close();
            },
          }),
        };
      },
    });
    const ownerAgent = new Agent({
      id: 'busy-claimed-owner',
      name: 'Busy Claimed Owner',
      instructions: 'Test',
      model,
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'busy-claimed-sender',
      name: 'Busy Claimed Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const target = { resourceId: 'busy-claimed-user', threadId: 'busy-claimed-thread' };
    const subscription = await ownerRuntime.subscribeToThread(ownerAgent, target, pubsub);
    const iterator = subscription.stream[Symbol.asyncIterator]();
    const firstRun = readNextRunWithParts(iterator);
    const claim = await ownerRuntime.claimThreadOwnership(ownerAgent, target, pubsub);
    const sendRemote = (contents: string) =>
      senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );

    try {
      await expect(sendRemote('start the run').accepted).resolves.toMatchObject({ action: 'deliver' });
      await waitForCondition(() => prompts.length === 1);
      const activeRunId = subscription.activeRunId();
      expect(activeRunId).toBeTruthy();

      // The sender cannot see the owner's run, so it asks for an idle wake; the owner
      // must still hand each input to the run already in flight, in order.
      const first = sendRemote('first input while busy');
      const second = sendRemote('second input while busy');
      await expect(first.accepted).resolves.toEqual({ action: 'deliver', runId: activeRunId });
      await expect(second.accepted).resolves.toEqual({ action: 'deliver', runId: activeRunId });

      releaseFirst();
      await expect(firstRun).resolves.toMatchObject({ value: { runId: activeRunId, text: 'answer 1. answer 2. ' } });
      await pubsub.flush();

      expect(prompts).toHaveLength(2);
      const firstAt = prompts[1]!.indexOf('first input while busy');
      const secondAt = prompts[1]!.indexOf('second input while busy');
      expect(firstAt).toBeGreaterThan(-1);
      expect(secondAt).toBeGreaterThan(firstAt);
      expect(prompts[1]!.split('first input while busy')).toHaveLength(2);
      expect(prompts[1]!.split('second input while busy')).toHaveLength(2);
    } finally {
      releaseFirst();
      claim.unsubscribe();
      subscription.unsubscribe();
    }
  });

  it('discards remote claimed-owner input pinned to a different run than the owner is running (#33465)', async () => {
    const pubsub = new ControlledLeasePubSub();
    const ownerRuntime = agentThreadStreamRuntime;
    const senderRuntime = new AgentThreadStreamRuntime();
    let releaseFirst!: () => void;
    const firstFinished = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    const prompts: string[] = [];
    const model = new MockLanguageModelV2({
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        const call = prompts.length;
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({ type: 'text-start', id: `text-${call}` });
              controller.enqueue({ type: 'text-delta', id: `text-${call}`, delta: `answer ${call}. ` });
              controller.enqueue({ type: 'text-end', id: `text-${call}` });
              if (call === 1) await firstFinished;
              controller.enqueue({
                type: 'finish',
                finishReason: 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              });
              controller.close();
            },
          }),
        };
      },
    });
    const ownerAgent = new Agent({ id: 'pinned-claimed-owner', name: 'Owner', instructions: 'Test', model, pubsub });
    const senderAgent = new Agent({
      id: 'pinned-claimed-sender',
      name: 'Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const target = { resourceId: 'pinned-claimed-user', threadId: 'pinned-claimed-thread' };
    const subscription = await ownerRuntime.subscribeToThread(ownerAgent, target, pubsub);
    const iterator = subscription.stream[Symbol.asyncIterator]();
    const firstRun = readNextRunWithParts(iterator);
    const claim = await ownerRuntime.claimThreadOwnership(ownerAgent, target, pubsub);
    const sendRemote = (contents: string, runId?: string) =>
      senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents },
        { ...target, ...(runId ? { runId } : {}), ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );

    try {
      await expect(sendRemote('start the run').accepted).resolves.toMatchObject({ action: 'deliver' });
      await waitForCondition(() => prompts.length === 1);
      const activeRunId = subscription.activeRunId();
      expect(activeRunId).toBeTruthy();

      await expect(sendRemote('meant for a finished run', 'finished-run').accepted).resolves.toEqual({
        action: 'discard',
      });
      await expect(sendRemote('pinned to the live run', activeRunId!).accepted).resolves.toEqual({
        action: 'deliver',
        runId: activeRunId,
      });

      releaseFirst();
      await firstRun;
      await pubsub.flush();
      expect(prompts.join('')).not.toContain('meant for a finished run');
      expect(prompts[1]).toContain('pinned to the live run');
    } finally {
      releaseFirst();
      claim.unsubscribe();
      subscription.unsubscribe();
    }
  });

  itOnLease.each(['a running run', 'a reserved run'] as const)(
    'gives remote input that joins %s its ifActive attributes, and input that wakes the owner its ifIdle ones',
    async joinKind => {
      const pubsub = new ControlledLeasePubSub();
      const ownerRuntime = agentThreadStreamRuntime;
      const senderRuntime = new AgentThreadStreamRuntime();
      let releaseFirst!: () => void;
      const firstFinished = new Promise<void>(resolve => {
        releaseFirst = resolve;
      });
      const prompts: string[] = [];
      const model = new MockLanguageModelV2({
        doStream: async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt));
          const call = prompts.length;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: new ReadableStream({
              async start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] });
                controller.enqueue({ type: 'text-start', id: `text-${call}` });
                controller.enqueue({ type: 'text-delta', id: `text-${call}`, delta: `answer ${call}. ` });
                controller.enqueue({ type: 'text-end', id: `text-${call}` });
                if (call === 1) await firstFinished;
                controller.enqueue({
                  type: 'finish',
                  finishReason: 'stop',
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                });
                controller.close();
              },
            }),
          };
        },
      });
      const kind = joinKind === 'a running run' ? 'running' : 'reserved';
      const ownerAgent = new Agent({
        id: `attributes-owner-${kind}`,
        name: 'Owner',
        instructions: 'Test',
        model,
        pubsub,
      });
      const senderAgent = new Agent({
        id: `attributes-sender-${kind}`,
        name: 'Sender',
        instructions: 'Test',
        model: createTextStreamModel('sender response'),
        pubsub,
      });
      const target = { resourceId: `attributes-user-${kind}`, threadId: `attributes-thread-${kind}` };
      const subscription = await ownerRuntime.subscribeToThread(ownerAgent, target, pubsub);
      const claim = await ownerRuntime.claimThreadOwnership(ownerAgent, target, pubsub);
      let releaseLease = () => {};
      let leaseRequested = false;
      if (kind === 'reserved') {
        pubsub.acquireLeaseWait = new Promise<void>(resolve => (releaseLease = resolve));
        pubsub.onAcquireLease = () => (leaseRequested = true);
      }
      // The sender can't see the owner's run, so only the owner knows which set applies.
      const sendRemote = (contents: string) =>
        senderRuntime.sendSignal(
          senderAgent,
          { type: 'user-message', contents },
          {
            ...target,
            ifActive: { attributes: { delivery: 'while-active' } },
            ifIdle: { behavior: 'wake', requireClaimedOwner: true, attributes: { delivery: 'while-idle' } },
          },
          pubsub,
        );

      try {
        const wake = sendRemote('wakes the owner');
        if (kind === 'reserved') await waitForCondition(() => leaseRequested);
        else {
          await expect(wake.accepted).resolves.toMatchObject({ action: 'deliver' });
          await waitForCondition(() => prompts.length === 1);
        }
        const first = sendRemote('first joined input');
        const second = sendRemote('second joined input');
        if (kind === 'reserved') {
          await waitForCondition(() =>
            pubsub.publishedData.some(
              data => data?.type === 'idle-signal-enqueued' && data.signal?.contents === 'second joined input',
            ),
          );
          await pubsub.flush();
          releaseLease();
        }
        const runId = (await wake.accepted).runId;
        await expect(first.accepted).resolves.toEqual({ action: 'deliver', runId });
        await expect(second.accepted).resolves.toEqual({ action: 'deliver', runId });
        releaseFirst();
        await waitForCondition(() => prompts.some(prompt => prompt.includes('second joined input')), 2_000);

        const all = prompts.join('\n');
        expect(all).toContain('<user delivery=\\"while-idle\\">wakes the owner</user>');
        expect(all).toContain('<user delivery=\\"while-active\\">first joined input</user>');
        expect(all).toContain('<user delivery=\\"while-active\\">second joined input</user>');
      } finally {
        releaseLease();
        releaseFirst();
        claim.unsubscribe();
        subscription.unsubscribe();
      }
    },
  );

  itOnLease(
    'hands remote claimed-owner input to an owner run that has reserved the thread but not started',
    async () => {
      const pubsub = new ControlledLeasePubSub();
      const ownerRuntime = agentThreadStreamRuntime;
      const senderRuntime = new AgentThreadStreamRuntime();
      const prompts: string[] = [];
      const model = new MockLanguageModelV2({
        doStream: async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt));
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 'text-1' },
              { type: 'text-delta', id: 'text-1', delta: `answer ${prompts.length}. ` },
              { type: 'text-end', id: 'text-1' },
              { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
            ]),
          };
        },
      });
      const ownerAgent = new Agent({
        id: 'reserved-claimed-owner',
        name: 'Reserved Claimed Owner',
        instructions: 'Test',
        model,
        pubsub,
      });
      const senderAgent = new Agent({
        id: 'reserved-claimed-sender',
        name: 'Reserved Claimed Sender',
        instructions: 'Test',
        model: createTextStreamModel('sender response'),
        pubsub,
      });
      const target = { resourceId: 'reserved-claimed-user', threadId: 'reserved-claimed-thread' };
      const subscription = await ownerRuntime.subscribeToThread(ownerAgent, target, pubsub);
      const firstRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
      const claim = await ownerRuntime.claimThreadOwnership(ownerAgent, target, pubsub);
      let releaseLease!: () => void;
      pubsub.acquireLeaseWait = new Promise<void>(resolve => {
        releaseLease = resolve;
      });
      let leaseRequested = false;
      pubsub.onAcquireLease = () => {
        leaseRequested = true;
      };
      const sendRemote = (contents: string) =>
        senderRuntime.sendSignal(
          senderAgent,
          { type: 'user-message', contents },
          { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
          pubsub,
        );

      try {
        const first = sendRemote('first input');
        await waitForCondition(() => leaseRequested);
        const second = sendRemote('second input');
        await waitForCondition(() =>
          pubsub.publishedData.some(
            data => data?.type === 'idle-signal-enqueued' && data.signal?.contents === 'second input',
          ),
        );
        await pubsub.flush();
        releaseLease();

        const firstAccepted = await first.accepted;
        expect(firstAccepted).toMatchObject({ action: 'deliver' });
        await expect(second.accepted).resolves.toEqual({ action: 'deliver', runId: firstAccepted.runId });
        await expect(firstRun).resolves.toMatchObject({ value: { runId: firstAccepted.runId, text: 'answer 1. ' } });
        await pubsub.flush();

        expect(prompts).toHaveLength(1);
        expect(prompts[0]!.indexOf('second input')).toBeGreaterThan(prompts[0]!.indexOf('first input'));
        expect(prompts[0]!.split('second input')).toHaveLength(2);
      } finally {
        releaseLease();
        claim.unsubscribe();
        subscription.unsubscribe();
      }
    },
  );

  itOnLease('ends remote claimed-owner input cancelled while it waits on a reserved owner run', async () => {
    const pubsub = new ControlledLeasePubSub();
    const senderRuntime = new AgentThreadStreamRuntime();
    const prompts: string[] = [];
    const model = new MockLanguageModelV2({
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 'text-1' },
            { type: 'text-delta', id: 'text-1', delta: 'answer. ' },
            { type: 'text-end', id: 'text-1' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ]),
        };
      },
    });
    const ownerAgent = new Agent({ id: 'reserved-cancel-owner', name: 'Owner', instructions: 'Test', model, pubsub });
    const senderAgent = new Agent({
      id: 'reserved-cancel-sender',
      name: 'Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const target = { resourceId: 'reserved-cancel-user', threadId: 'reserved-cancel-thread' };
    const subscription = await agentThreadStreamRuntime.subscribeToThread(ownerAgent, target, pubsub);
    const firstRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
    const claim = await agentThreadStreamRuntime.claimThreadOwnership(ownerAgent, target, pubsub);
    let releaseLease!: () => void;
    pubsub.acquireLeaseWait = new Promise<void>(resolve => {
      releaseLease = resolve;
    });
    let leaseRequested = false;
    pubsub.onAcquireLease = () => {
      leaseRequested = true;
    };
    const attributes = { messageId: 'reserved-cancel-message', sourcePeerId: 'reserved-cancel-peer' };
    const sendRemote = (contents: string, signalAttributes?: typeof attributes) =>
      senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents, ...(signalAttributes ? { attributes: signalAttributes } : {}) },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );

    try {
      const first = sendRemote('first input');
      await waitForCondition(() => leaseRequested);
      const cancelledInput = sendRemote('cancelled input', attributes);
      await waitForCondition(() =>
        pubsub.publishedData.some(
          data => data?.type === 'idle-signal-enqueued' && data.signal?.contents === 'cancelled input',
        ),
      );
      await pubsub.flush();
      expect(
        (
          await agentThreadStreamRuntime.cancelQueuedMessages(
            ownerAgent,
            { ...target, signalIds: [cancelledInput.signal.id] },
            pubsub,
          )
        ).cancelledSignalIds,
      ).toEqual([cancelledInput.signal.id]);
      releaseLease();

      await expect(first.accepted).resolves.toMatchObject({ action: 'deliver' });
      // As for queued input on an idle owner, the first attempt was accepted; a retry learns it was cancelled.
      await expect(cancelledInput.accepted).resolves.toMatchObject({ action: 'deliver' });
      await expect(sendRemote('cancelled input', attributes).accepted).rejects.toThrow('cancelled before it ran');
      await expect(firstRun).resolves.toMatchObject({ value: { text: 'answer. ' } });
      await pubsub.flush();
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain('first input');
      expect(prompts[0]).not.toContain('cancelled input');
    } finally {
      releaseLease();
      claim.unsubscribe();
      subscription.unsubscribe();
    }
  });

  it.each([
    ['queueSignal', 'this'],
    ['queueMessage', 'this'],
    ['queueSignal', 'an older'],
    ['queueMessage', 'an older'],
  ] as const)(
    'keeps remote %s input from %s version waiting until the busy claimed owner run finishes',
    async (method, version) => {
      const pubsub = new ControlledLeasePubSub();
      if (version === 'an older') {
        // A sender from before claimed-owner input could join a run in flight sends no intent with its request.
        const publish = pubsub.publish.bind(pubsub);
        pubsub.publish = (topic, event) => {
          if (event.data?.type !== 'idle-signal-enqueued') return publish(topic, event);
          const { waitForIdle: _wait, joinActiveRun: _join, ...older } = event.data;
          return publish(topic, { ...event, data: older });
        };
      }
      const senderRuntime = new AgentThreadStreamRuntime();
      let releaseFirst!: () => void;
      const firstFinished = new Promise<void>(resolve => {
        releaseFirst = resolve;
      });
      const prompts: string[] = [];
      const model = new MockLanguageModelV2({
        doStream: async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt));
          const call = prompts.length;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: new ReadableStream({
              async start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] });
                controller.enqueue({ type: 'text-start', id: `text-${call}` });
                controller.enqueue({ type: 'text-delta', id: `text-${call}`, delta: `answer ${call}. ` });
                controller.enqueue({ type: 'text-end', id: `text-${call}` });
                if (call === 1) await firstFinished;
                controller.enqueue({
                  type: 'finish',
                  finishReason: 'stop',
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                });
                controller.close();
              },
            }),
          };
        },
      });
      const ownerAgent = new Agent({
        id: `queue-owner-${method}`,
        name: 'Queue Owner',
        instructions: 'Test',
        model,
        pubsub,
      });
      const senderAgent = new Agent({
        id: `queue-sender-${method}`,
        name: 'Queue Sender',
        instructions: 'Test',
        model: createTextStreamModel('sender response'),
        pubsub,
      });
      const target = { resourceId: `queue-claimed-user-${method}`, threadId: `queue-claimed-thread-${method}` };
      const subscription = await agentThreadStreamRuntime.subscribeToThread(ownerAgent, target, pubsub);
      const iterator = subscription.stream[Symbol.asyncIterator]();
      const firstRun = readNextRunWithParts(iterator);
      const claim = await agentThreadStreamRuntime.claimThreadOwnership(ownerAgent, target, pubsub);
      const claimedTarget = { ...target, ifIdle: { behavior: 'wake' as const, requireClaimedOwner: true } };

      try {
        await senderRuntime.sendSignal(
          senderAgent,
          { type: 'user-message', contents: 'start the run' },
          claimedTarget,
          pubsub,
        ).accepted;
        await waitForCondition(() => prompts.length === 1);
        const activeRunId = subscription.activeRunId();

        // The sender cannot see the owner's run, so its queue falls back to an idle wake.
        // The owner must still treat it as queued: it waits for the run to finish.
        const queued =
          method === 'queueSignal'
            ? senderRuntime.queueSignal(
                senderAgent,
                { type: 'user-message', contents: 'queued input' },
                claimedTarget,
                pubsub,
              )
            : senderRuntime.queueMessage(senderAgent, 'queued input', claimedTarget, pubsub);
        const accepted = await queued.accepted;
        expect(accepted.action).toBe('deliver');
        expect(accepted.runId).not.toBe(activeRunId);

        releaseFirst();
        await expect(firstRun).resolves.toMatchObject({ value: { runId: activeRunId, text: 'answer 1. ' } });
        const queuedRun = await readNextRunWithParts(iterator);
        expect(queuedRun.value.runId).not.toBe(activeRunId);
        expect(prompts).toHaveLength(2);
        expect(prompts[0]).not.toContain('queued input');
        expect(prompts[1]!.split('queued input')).toHaveLength(2);
      } finally {
        releaseFirst();
        claim.unsubscribe();
        subscription.unsubscribe();
      }
    },
  );

  itOnLease.each(['remote', 'local'] as const)(
    'runs %s input that joined a queued wake reservation when that wake is cancelled',
    async kind => {
      const pubsub = new ControlledLeasePubSub();
      const senderRuntime = new AgentThreadStreamRuntime();
      let releaseFirst!: () => void;
      const firstFinished = new Promise<void>(resolve => {
        releaseFirst = resolve;
      });
      const prompts: string[] = [];
      const model = new MockLanguageModelV2({
        doStream: async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt));
          const call = prompts.length;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: new ReadableStream({
              async start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] });
                controller.enqueue({ type: 'text-start', id: `text-${call}` });
                controller.enqueue({ type: 'text-delta', id: `text-${call}`, delta: `answer ${call}. ` });
                controller.enqueue({ type: 'text-end', id: `text-${call}` });
                if (call === 1) await firstFinished;
                controller.enqueue({
                  type: 'finish',
                  finishReason: 'stop',
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                });
                controller.close();
              },
            }),
          };
        },
      });
      const ownerAgent = new Agent({
        id: `wake-cancel-owner-${kind}`,
        name: 'Owner',
        instructions: 'Test',
        model,
        pubsub,
      });
      const senderAgent = new Agent({
        id: `wake-cancel-sender-${kind}`,
        name: 'Sender',
        instructions: 'Test',
        model: createTextStreamModel('sender response'),
        pubsub,
      });
      const target = { resourceId: `wake-cancel-user-${kind}`, threadId: `wake-cancel-thread-${kind}` };
      const claimedTarget = { ...target, ifIdle: { behavior: 'wake' as const, requireClaimedOwner: true } };
      const subscription = await agentThreadStreamRuntime.subscribeToThread(ownerAgent, target, pubsub);
      const claim = await agentThreadStreamRuntime.claimThreadOwnership(ownerAgent, target, pubsub);
      let releaseTransfer = () => {};

      try {
        await senderRuntime.sendSignal(
          senderAgent,
          { type: 'user-message', contents: 'start the run' },
          claimedTarget,
          pubsub,
        ).accepted;
        await waitForCondition(() => prompts.length === 1);
        // Queued input waits for the run to end, then reserves the thread for its own run.
        const queued = senderRuntime.queueSignal(
          senderAgent,
          { type: 'user-message', contents: 'queued then cancelled', id: `wake-cancel-queued-${kind}` },
          claimedTarget,
          pubsub,
        );
        await expect(queued.accepted).resolves.toMatchObject({ action: 'deliver' });

        // Hold the reservation's lease handover so input can join it before it starts.
        let transferring = false;
        pubsub.transferLeaseWait = new Promise<void>(resolve => (releaseTransfer = resolve));
        pubsub.onTransferLease = () => (transferring = true);
        releaseFirst();
        await waitForCondition(() => transferring, 2_000);

        const joined =
          kind === 'remote'
            ? senderRuntime.sendSignal(
                senderAgent,
                { type: 'user-message', contents: 'joined input' },
                claimedTarget,
                pubsub,
              )
            : agentThreadStreamRuntime.sendSignal(
                ownerAgent,
                { type: 'user-message', contents: 'joined input' },
                claimedTarget,
                pubsub,
              );
        void joined.accepted.catch(() => {});
        await new Promise(resolve => setTimeout(resolve, 100));
        await pubsub.flush();

        // The queued wake is cancelled while its reservation is still being admitted.
        await agentThreadStreamRuntime.cancelQueuedMessages(
          ownerAgent,
          { ...target, signalIds: [`wake-cancel-queued-${kind}`] },
          pubsub,
        );
        pubsub.transferLeaseWait = undefined;
        releaseTransfer();

        // Input acknowledged as delivered must reach a model request; otherwise it must be refused.
        const accepted = await joined.accepted.then(
          result => result,
          () => undefined,
        );
        if (accepted) {
          await waitForCondition(() => prompts.some(prompt => prompt.includes('joined input')), 2_000);
          expect(prompts.filter(prompt => prompt.includes('joined input'))).toHaveLength(1);
        }
        expect(prompts.some(prompt => prompt.includes('queued then cancelled'))).toBe(false);
      } finally {
        releaseFirst();
        releaseTransfer();
        claim.unsubscribe();
        subscription.unsubscribe();
      }
    },
  );

  itOnLease.each([
    ['a running run', 'slow'],
    ['a running run', 'rejecting'],
    ['a reserved run', 'slow'],
    ['a reserved run', 'rejecting'],
  ] as const)(
    'joins remote claimed-owner input to %s without waiting on a %s stream-options factory',
    async (joinKind, factoryKind) => {
      const pubsub = new ControlledLeasePubSub();
      const ownerRuntime = agentThreadStreamRuntime;
      const senderRuntime = new AgentThreadStreamRuntime();
      const held = createBlockingFirstTextStreamModel('held answer', 'later answer');
      const ownerAgent = new Agent({
        id: 'factory-owner',
        name: 'Factory Owner',
        instructions: 'Test',
        model: held.model,
        pubsub,
      });
      const senderAgent = new Agent({
        id: 'factory-sender',
        name: 'Factory Sender',
        instructions: 'Test',
        model: createTextStreamModel('sender response'),
        pubsub,
      });
      const target = { resourceId: 'factory-user', threadId: `factory-thread-${joinKind}-${factoryKind}` };
      // The first wake gets its options; every later call is slow or fails, and a join must not need them.
      let factoryCalls = 0;
      const streamOptions = () => {
        factoryCalls++;
        if (factoryCalls === 1) return {};
        return factoryKind === 'slow'
          ? new Promise<AgentExecutionOptions<any>>(() => {})
          : Promise.reject(new Error('stream options unavailable'));
      };
      const subscription = await ownerRuntime.subscribeToThread(ownerAgent, target, pubsub);
      const claim = await ownerRuntime.claimThreadOwnership(ownerAgent, { ...target, streamOptions }, pubsub);
      let releaseLease = () => {};
      let leaseRequested = false;
      if (joinKind === 'a reserved run') {
        pubsub.acquireLeaseWait = new Promise<void>(resolve => (releaseLease = resolve));
        pubsub.onAcquireLease = () => (leaseRequested = true);
      }
      const sendRemote = (contents: string) =>
        senderRuntime.sendSignal(
          senderAgent,
          { type: 'user-message', contents },
          { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
          pubsub,
        );

      try {
        const first = sendRemote('first input');
        if (joinKind === 'a reserved run') {
          await waitForCondition(() => leaseRequested);
        } else {
          await expect(first.accepted).resolves.toMatchObject({ action: 'deliver' });
          await waitForCondition(() => held.getStreamCount() === 1);
        }
        const second = sendRemote('second input');
        if (joinKind === 'a reserved run') {
          await waitForCondition(
            () => factoryCalls >= 2 || pubsub.publishedData.some(data => data?.signal?.contents === 'second input'),
          );
          await pubsub.flush();
          releaseLease();
        }
        const firstAccepted = await first.accepted;
        await expect(
          withTimeout(second.accepted, 'the join waited on the stream-options factory', 2_000),
        ).resolves.toEqual({
          action: 'deliver',
          runId: firstAccepted.runId,
        });
      } finally {
        releaseLease();
        held.releaseFirst();
        claim.unsubscribe();
        subscription.unsubscribe();
      }
    },
  );

  itOnLease("keeps remote claimed-owner input out of another agent's reserved run", async () => {
    const pubsub = new ControlledLeasePubSub();
    const senderRuntime = new AgentThreadStreamRuntime();
    const target = { resourceId: 'other-agent-reserved-user', threadId: 'other-agent-reserved-thread' };
    const ownerPrompts: string[] = [];
    const otherPrompts: string[] = [];
    const answer = [
      { type: 'stream-start' as const, warnings: [] },
      { type: 'text-start' as const, id: 'answer' },
      { type: 'text-delta' as const, id: 'answer', delta: 'complete' },
      { type: 'text-end' as const, id: 'answer' },
      {
        type: 'finish' as const,
        finishReason: 'stop' as const,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      },
    ];
    const ownerAgent = new Agent({
      id: 'reserved-owner-agent',
      name: 'Reserved Owner',
      instructions: 'Owner',
      model: new MockLanguageModelV2({
        doStream: async ({ prompt }) => {
          ownerPrompts.push(JSON.stringify(prompt));
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream(answer),
          };
        },
      }),
      pubsub,
    });
    const otherAgent = new Agent({
      id: 'reserved-other-agent',
      name: 'Reserved Other',
      instructions: 'Other',
      model: new MockLanguageModelV2({
        doStream: async ({ prompt, abortSignal }) => {
          otherPrompts.push(JSON.stringify(prompt));
          if (otherPrompts.length > 1) {
            return {
              rawCall: { rawPrompt: null, rawSettings: {} },
              warnings: [],
              stream: convertArrayToReadableStream(answer),
            };
          }
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] });
                controller.enqueue({ type: 'text-start', id: 'held' });
                controller.enqueue({ type: 'text-delta', id: 'held', delta: 'held' });
                abortSignal?.addEventListener('abort', () => controller.error(abortSignal.reason), { once: true });
              },
            }),
          };
        },
      }),
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'reserved-other-sender',
      name: 'Reserved Other Sender',
      instructions: 'Sender',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const claim = await ownerAgent.claimThreadOwnership(target);
    expect(claim.claimed).toBe(true);
    const abort = new AbortController();
    let releaseTransfer!: () => void;
    const transferGate = new Promise<void>(resolve => {
      releaseTransfer = resolve;
    });
    let consumption: Promise<void> | undefined;
    try {
      const output = await otherAgent.stream('initial other run', {
        memory: { thread: target.threadId, resource: target.resourceId },
        abortSignal: abort.signal,
      });
      consumption = (async () => {
        for await (const _part of output.fullStream) {
          // drain
        }
      })();
      await vi.waitFor(() => expect(otherPrompts).toHaveLength(1));
      await otherAgent.sendSignal({ type: 'user-message', contents: 'other agent follow-up' }, target).accepted;

      // Abort hands the thread to the other agent's follow-up run; hold it while it is
      // reserved but not started.
      let transferring = false;
      pubsub.transferLeaseWait = transferGate;
      pubsub.onTransferLease = () => {
        transferring = true;
      };
      abort.abort();
      await vi.waitFor(() => expect(transferring).toBe(true));

      const incoming = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'input for the owner' },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await vi.waitFor(() =>
        expect(
          pubsub.publishedData.some(
            data => data?.type === 'idle-signal-enqueued' && data.signal?.contents === 'input for the owner',
          ),
        ).toBe(true),
      );
      await pubsub.flush();
      releaseTransfer();

      await expect(incoming.accepted).resolves.toMatchObject({ action: 'deliver' });
      await vi.waitFor(() => expect(ownerPrompts).toHaveLength(1));
      expect(ownerPrompts[0]).toContain('input for the owner');
      expect(otherPrompts.join('')).not.toContain('input for the owner');
    } finally {
      releaseTransfer();
      abort.abort();
      await consumption?.catch(() => {});
      claim.unsubscribe();
    }
  });

  it('rejects remote claimed-owner delivery when stream admission fails', async () => {
    const pubsub = new ControlledLeasePubSub();
    const ownerRuntime = new AgentThreadStreamRuntime();
    const senderRuntime = new AgentThreadStreamRuntime();
    const ownerAgent = {
      id: 'rejected-owner',
      stream: vi.fn().mockRejectedValue(new Error('stream admission failed')),
    } as unknown as Agent;
    const senderAgent = new Agent({
      id: 'rejected-sender',
      name: 'Rejected Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const claim = await ownerRuntime.claimThreadOwnership(
      ownerAgent,
      { resourceId: 'rejected-user', threadId: 'rejected-thread' },
      pubsub,
    );

    const signalResult = senderRuntime.sendSignal(
      senderAgent,
      { type: 'user-message', contents: 'reject failed admission' },
      {
        resourceId: 'rejected-user',
        threadId: 'rejected-thread',
        ifIdle: { behavior: 'wake', requireClaimedOwner: true },
      },
      pubsub,
    );

    await expect(signalResult.accepted).rejects.toThrow('stream admission failed');

    claim.unsubscribe();
  });

  it('keeps an admitted claimed-owner run when acknowledgement publication rejects after delivery', async () => {
    const pubsub = new ControlledLeasePubSub();
    const ownerRuntime = new AgentThreadStreamRuntime();
    const senderRuntime = new AgentThreadStreamRuntime();
    const ownerAgent = new Agent({
      id: 'delivered-ack-owner',
      name: 'Delivered Ack Owner',
      instructions: 'Test',
      model: createTextStreamModel('admitted owner response'),
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'delivered-ack-sender',
      name: 'Delivered Ack Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const subscription = await ownerRuntime.subscribeToThread(
      ownerAgent,
      { resourceId: 'delivered-ack-user', threadId: 'delivered-ack-thread' },
      pubsub,
    );
    const nextRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
    const claim = await ownerRuntime.claimThreadOwnership(
      ownerAgent,
      { resourceId: 'delivered-ack-user', threadId: 'delivered-ack-thread' },
      pubsub,
    );
    pubsub.rejectPublishedTypes.add('idle-signal-accepted');

    const signalResult = senderRuntime.sendSignal(
      senderAgent,
      { type: 'user-message', contents: 'admit despite post-delivery rejection' },
      {
        resourceId: 'delivered-ack-user',
        threadId: 'delivered-ack-thread',
        ifIdle: { behavior: 'wake', requireClaimedOwner: true },
      },
      pubsub,
    );

    await expect(signalResult.accepted).resolves.toMatchObject({ action: 'deliver' });
    await expect(nextRun).resolves.toMatchObject({ value: { text: 'admitted owner response' } });
    expect(pubsub.publishedData.filter(data => data?.type === 'idle-signal-rejected')).toHaveLength(0);

    claim.unsubscribe();
    subscription.unsubscribe();
  });

  it('deduplicates a retried logical message when the acceptance reply is lost', async () => {
    const pubsub = new DroppingAcceptanceReplyPubSub();
    const ownerRuntime = new AgentThreadStreamRuntime();
    const senderRuntime = new AgentThreadStreamRuntime();
    const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel(
      'first retried owner response',
      'duplicate retried owner response',
    );
    const ownerAgent = new Agent({
      id: 'retry-logical-owner',
      name: 'Retry Logical Owner',
      instructions: 'Test',
      model,
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'retry-logical-sender',
      name: 'Retry Logical Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const target = { resourceId: 'retry-logical-user', threadId: 'retry-logical-thread' };
    const attributes = { messageId: 'retry-logical-message', sourcePeerId: 'retry-logical-peer' };
    const subscription = await ownerRuntime.subscribeToThread(ownerAgent, target, pubsub);
    const firstRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
    const claim = await ownerRuntime.claimThreadOwnership(ownerAgent, target, pubsub);
    pubsub.droppedAcceptanceReplies = 1;

    try {
      const firstSignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'wake the owner exactly once', attributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await waitForCondition(() => getStreamCount() === 1);
      await waitForCondition(() => pubsub.publishedData.some(data => data?.type === 'idle-signal-accepted'));
      const originalRunId = pubsub.publishedData.find(data => data?.type === 'idle-signal-accepted')?.runId;
      expect(originalRunId).toBeTruthy();

      // The sender never received that acknowledgement, so it retries the same
      // logical message. The retry mints a fresh transport request id, which the
      // request-id dedup cannot catch, so the owner must recognise the logical
      // identity and report the acceptance it already made instead of waking again.
      const retrySignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'wake the owner exactly once', attributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await expect(retrySignal.accepted).resolves.toMatchObject({ action: 'deliver', runId: originalRunId });
      expect(getStreamCount()).toBe(1);

      releaseFirst();
      await firstRun;
      await pubsub.flush();
      expect(getStreamCount()).toBe(1);
      expect(pubsub.publishedData.filter(data => data?.type === 'idle-signal-rejected')).toHaveLength(0);
      // The first attempt stays pending until its acceptance timeout; swallow the
      // eventual rejection so it cannot surface as an unhandled rejection.
      void firstSignal.accepted.catch(() => {});
    } finally {
      releaseFirst();
      claim.unsubscribe();
      subscription.unsubscribe();
    }
  });

  it('resolves a retry of a completed logical message to the completed run', async () => {
    const pubsub = new ControlledLeasePubSub();
    const ownerRuntime = new AgentThreadStreamRuntime();
    const senderRuntime = new AgentThreadStreamRuntime();
    const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel(
      'completed retried owner response',
      'unexpected duplicate owner response',
    );
    const ownerAgent = new Agent({
      id: 'retry-completed-owner',
      name: 'Retry Completed Owner',
      instructions: 'Test',
      model,
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'retry-completed-sender',
      name: 'Retry Completed Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const target = { resourceId: 'retry-completed-user', threadId: 'retry-completed-thread' };
    const attributes = { messageId: 'retry-completed-message', sourcePeerId: 'retry-completed-peer' };
    const subscription = await ownerRuntime.subscribeToThread(ownerAgent, target, pubsub);
    const firstRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
    const claim = await ownerRuntime.claimThreadOwnership(ownerAgent, target, pubsub);

    try {
      const firstSignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'complete the owner run once', attributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      const firstAccepted = await firstSignal.accepted;
      expect(firstAccepted).toMatchObject({ action: 'deliver' });
      await waitForCondition(() => getStreamCount() === 1);

      releaseFirst();
      await expect(firstRun).resolves.toMatchObject({ value: { text: 'completed retried owner response' } });

      const retrySignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'complete the owner run once', attributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await expect(retrySignal.accepted).resolves.toMatchObject({
        action: 'deliver',
        runId: (firstAccepted as { runId: string }).runId,
      });
      await pubsub.flush();
      expect(getStreamCount()).toBe(1);
    } finally {
      releaseFirst();
      claim.unsubscribe();
      subscription.unsubscribe();
    }
  });

  it('reports the terminal cancellation to a retry of a cancelled queued message', async () => {
    const pubsub = new ControlledLeasePubSub();
    // The owner agent runs on the process-wide runtime, so the queued message joins its run.
    const ownerRuntime = agentThreadStreamRuntime;
    const senderRuntime = new AgentThreadStreamRuntime();
    const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel(
      'held owner response',
      'unexpected drained owner response',
    );
    const ownerAgent = new Agent({
      id: 'retry-cancelled-owner',
      name: 'Retry Cancelled Owner',
      instructions: 'Test',
      model,
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'retry-cancelled-sender',
      name: 'Retry Cancelled Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const target = { resourceId: 'retry-cancelled-user', threadId: 'retry-cancelled-thread' };
    const attributes = { messageId: 'retry-cancelled-message', sourcePeerId: 'retry-cancelled-peer' };
    const subscription = await ownerRuntime.subscribeToThread(ownerAgent, target, pubsub);
    const firstRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
    const claim = await ownerRuntime.claimThreadOwnership(ownerAgent, target, pubsub);

    try {
      const holdSignal = senderRuntime.sendSignal(
        senderAgent,
        {
          type: 'user-message',
          contents: 'hold the thread',
          attributes: { messageId: 'retry-cancelled-hold', sourcePeerId: 'retry-cancelled-peer' },
        },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await expect(holdSignal.accepted).resolves.toMatchObject({ action: 'deliver' });
      await waitForCondition(() => getStreamCount() === 1);

      const queuedSignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'queue then cancel', attributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await expect(queuedSignal.accepted).resolves.toMatchObject({ action: 'deliver' });
      expect(getStreamCount()).toBe(1);

      const cancelled = await ownerRuntime.cancelQueuedMessages(
        ownerAgent,
        { ...target, signalIds: [queuedSignal.signal.id] },
        pubsub,
      );
      expect(cancelled.cancelledSignalIds).toEqual([queuedSignal.signal.id]);

      const retrySignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'queue then cancel', attributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await expect(retrySignal.accepted).rejects.toThrow('cancelled before it ran');
      expect(getStreamCount()).toBe(1);

      releaseFirst();
      await expect(firstRun).resolves.toMatchObject({ value: { text: 'held owner response' } });
      await pubsub.flush();
      expect(getStreamCount()).toBe(1);
    } finally {
      releaseFirst();
      claim.unsubscribe();
      subscription.unsubscribe();
    }
  });

  it('reports the terminal cancellation to a retry of a message cancelled as it reaches a request in flight', async () => {
    const pubsub = new ControlledLeasePubSub();
    const ownerRuntime = agentThreadStreamRuntime;
    const senderRuntime = new AgentThreadStreamRuntime();
    const target = { resourceId: 'abort-cancelled-user', threadId: 'abort-cancelled-thread' };
    const attributes = { messageId: 'abort-cancelled-message', sourcePeerId: 'abort-cancelled-peer' };
    let cancelOnAbort: (() => void) | undefined;
    const prompts: string[] = [];
    const model = new MockLanguageModelV2({
      doStream: async ({ prompt, abortSignal }) => {
        prompts.push(JSON.stringify(prompt));
        const call = prompts.length;
        // The first request holds before any response content, so queued input cuts it short.
        abortSignal?.addEventListener('abort', () => cancelOnAbort?.(), { once: true });
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              if (call === 1) await new Promise(resolve => abortSignal?.addEventListener('abort', resolve));
              controller.enqueue({ type: 'text-start', id: `text-${call}` });
              controller.enqueue({ type: 'text-delta', id: `text-${call}`, delta: `answer ${call}.` });
              controller.enqueue({ type: 'text-end', id: `text-${call}` });
              controller.enqueue({
                type: 'finish',
                finishReason: 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              });
              controller.close();
            },
          }),
        };
      },
    });
    const ownerAgent = new Agent({ id: 'abort-cancelled-owner', name: 'Owner', instructions: 'Test', model, pubsub });
    const senderAgent = new Agent({
      id: 'abort-cancelled-sender',
      name: 'Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const subscription = await ownerRuntime.subscribeToThread(ownerAgent, target, pubsub);
    const firstRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
    const claim = await ownerRuntime.claimThreadOwnership(ownerAgent, target, pubsub);
    const sendRemote = (contents: string, signalAttributes?: Record<string, string>) =>
      senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents, ...(signalAttributes ? { attributes: signalAttributes } : {}) },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );

    try {
      await expect(sendRemote('start the run').accepted).resolves.toMatchObject({ action: 'deliver' });
      await waitForCondition(() => prompts.length === 1);

      // The input cuts the held request short, and the request's abort cancels the input at once,
      // before its delivery has finished.
      let cancelledIds: Promise<{ cancelledSignalIds: string[] }> | undefined;
      const queued = sendRemote('cancel me as I arrive', attributes);
      cancelOnAbort = () => {
        cancelOnAbort = undefined;
        cancelledIds = ownerRuntime.cancelQueuedMessages(
          ownerAgent,
          { ...target, signalIds: [queued.signal.id] },
          pubsub,
        );
      };
      await expect(queued.accepted).resolves.toMatchObject({ action: 'deliver' });
      expect(await cancelledIds).toEqual({ cancelledSignalIds: [queued.signal.id] });

      const retry = sendRemote('cancel me as I arrive', attributes);
      await expect(retry.accepted).rejects.toThrow('cancelled before it ran');

      await firstRun;
      await pubsub.flush();
      expect(prompts.some(prompt => prompt.includes('cancel me as I arrive'))).toBe(false);
    } finally {
      claim.unsubscribe();
      subscription.unsubscribe();
    }
  });

  it('keeps a queued message on one thread accepted when a message with the same id is cancelled on another', async () => {
    const pubsub = new ControlledLeasePubSub();
    const ownerRuntime = agentThreadStreamRuntime;
    const senderRuntime = new AgentThreadStreamRuntime();
    const senderAgent = new Agent({
      id: 'same-id-sender',
      name: 'Same Id Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    // Two owners, each holding its own thread busy, receive input with one caller-chosen signal id.
    const owners = ['a', 'b'].map(name => {
      const held = createBlockingFirstTextStreamModel(`held ${name}`, `later ${name}`);
      return {
        ...held,
        agent: new Agent({
          id: `same-id-owner-${name}`,
          name: `Owner ${name}`,
          instructions: 'Test',
          model: held.model,
          pubsub,
        }),
        target: { resourceId: 'same-id-user', threadId: `same-id-thread-${name}` },
        attributes: { messageId: `same-id-message-${name}`, sourcePeerId: 'same-id-peer' },
      };
    });
    const sendRemote = (
      owner: (typeof owners)[number],
      contents: string,
      attributes: Record<string, string>,
      id?: string,
    ) =>
      senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents, attributes, ...(id ? { id } : {}) },
        { ...owner.target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
    const subscriptions = await Promise.all(
      owners.map(owner => ownerRuntime.subscribeToThread(owner.agent, owner.target, pubsub)),
    );
    const claims = await Promise.all(
      owners.map(owner => ownerRuntime.claimThreadOwnership(owner.agent, owner.target, pubsub)),
    );

    try {
      for (const owner of owners) {
        const hold = sendRemote(owner, 'hold the thread', {
          ...owner.attributes,
          messageId: `${owner.attributes.messageId}-hold`,
        });
        await expect(hold.accepted).resolves.toMatchObject({ action: 'deliver' });
        await waitForCondition(() => owner.getStreamCount() === 1);
      }
      const [a, b] = owners as [(typeof owners)[number], (typeof owners)[number]];
      const queuedA = sendRemote(a, 'cancel me', a.attributes, 'shared-signal-id');
      const queuedB = sendRemote(b, 'keep me', b.attributes, 'shared-signal-id');
      await expect(queuedA.accepted).resolves.toMatchObject({ action: 'deliver' });
      await expect(queuedB.accepted).resolves.toMatchObject({ action: 'deliver' });

      const cancelled = await ownerRuntime.cancelQueuedMessages(
        a.agent,
        { ...a.target, signalIds: ['shared-signal-id'] },
        pubsub,
      );
      expect(cancelled.cancelledSignalIds).toEqual(['shared-signal-id']);

      // Thread a's message was cancelled; thread b's, with the same signal id, was not.
      await expect(sendRemote(a, 'cancel me', a.attributes).accepted).rejects.toThrow('cancelled before it ran');
      await expect(sendRemote(b, 'keep me', b.attributes).accepted).resolves.toMatchObject({ action: 'deliver' });
    } finally {
      for (const owner of owners) owner.releaseFirst();
      for (const claim of claims) claim.unsubscribe();
      for (const subscription of subscriptions) subscription.unsubscribe();
    }
  });

  it('releases the logical message reservation when the owner rejects its stream options, so a retry can route', async () => {
    const pubsub = new ControlledLeasePubSub();
    const ownerRuntime = new AgentThreadStreamRuntime();
    const senderRuntime = new AgentThreadStreamRuntime();
    const model = createTextStreamModel('routed owner response');
    const ownerAgent = new Agent({
      id: 'retry-stream-options-owner',
      name: 'Retry Stream Options Owner',
      instructions: 'Test',
      model,
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'retry-stream-options-sender',
      name: 'Retry Stream Options Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const target = { resourceId: 'retry-stream-options-user', threadId: 'retry-stream-options-thread' };
    const attributes = { messageId: 'retry-stream-options-message', sourcePeerId: 'retry-stream-options-peer' };
    const subscription = await ownerRuntime.subscribeToThread(ownerAgent, target, pubsub);
    // Only the first wake attempt fails to resolve its options. Claiming the thread
    // must still be able to resolve them, so the flag is raised after the claim.
    let failNextStreamOptions = false;
    const claim = await ownerRuntime.claimThreadOwnership(
      ownerAgent,
      {
        resourceId: target.resourceId,
        threadId: target.threadId,
        streamOptions: () => {
          if (failNextStreamOptions) {
            failNextStreamOptions = false;
            throw new Error('retry stream options rejected');
          }
          return {};
        },
      },
      pubsub,
    );
    failNextStreamOptions = true;

    try {
      const firstSignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'route the retried wake', attributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      // The attempt never admitted a run, so the sender must be told it failed
      // rather than that this logical message was already accepted.
      await expect(firstSignal.accepted).rejects.toThrow('retry stream options rejected');
      expect(model.doStreamCalls ?? []).toHaveLength(0);

      // The retry carries the same logical identity. Its fresh transport request id
      // cannot reach the reservation, so only releasing it on the failed attempt lets
      // this wake route instead of being resolved to a run that never started.
      const retryRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
      const retrySignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'route the retried wake', attributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await expect(retrySignal.accepted).resolves.toMatchObject({ action: 'deliver' });
      // A leaked reservation resolves the retry without running it, so assert the
      // wake actually reached the model before waiting on the run to finish.
      await waitForCondition(() => (model.doStreamCalls ?? []).length === 1);
      await expect(retryRun).resolves.toMatchObject({ value: { text: 'routed owner response' } });
      expect(failNextStreamOptions).toBe(false);
      expect(model.doStreamCalls ?? []).toHaveLength(1);
    } finally {
      claim.unsubscribe();
      subscription.unsubscribe();
    }
  });

  it('holds a concurrent retry until the first admission resolves, so a rejected wake is not reported as delivered', async () => {
    const scope = { resourceId: 'race-admission', threadId: 'race-admission' };
    const pubsub = new ControlledLeasePubSub();
    const model = createTextStreamModel('unused');
    const agent = new Agent({ id: 'race-admission', name: 'Race Admission', instructions: 'Test', model, pubsub });
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let entered!: () => void;
    const entering = new Promise<void>(resolve => {
      entered = resolve;
    });
    let streamOptionsCalls = 0;
    const claim = await agent.claimThreadOwnership({
      ...scope,
      streamOptions: async () => {
        streamOptionsCalls += 1;
        entered();
        await gate;
        throw new Error('concurrent retry rejected');
      },
    });
    const attributes = { messageId: 'race-admission-message', sourcePeerId: 'race-admission-peer' };
    const first = agent.sendSignal({ type: 'user-message', contents: 'race the admission', attributes }, scope);
    void first.accepted.catch(() => {});
    try {
      // The first delivery has reserved the logical message and is still resolving
      // its admission: it has neither queued nor started a run, and may still reject.
      await entering;

      // The retry carries the same logical identity with a fresh transport request
      // id, so only the shared reservation can recognise it. It must wait for the
      // first attempt's real admission instead of being answered from the
      // provisional reservation, which would report a delivery for a wake that
      // never ran.
      const retry = agent.sendSignal({ type: 'user-message', contents: 'race the admission', attributes }, scope);
      let retrySettled = false;
      const retryAccepted = retry.accepted.then(
        value => {
          retrySettled = true;
          return value;
        },
        error => {
          retrySettled = true;
          throw error;
        },
      );
      void retryAccepted.catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(retrySettled).toBe(false);
      // The retry did not start an admission of its own while the first was pending.
      expect(streamOptionsCalls).toBe(1);

      release();
      await expect(first.accepted).rejects.toThrow('concurrent retry rejected');
      await expect(retryAccepted).rejects.toThrow('concurrent retry rejected');
      expect(model.doStreamCalls).toHaveLength(0);
    } finally {
      release();
      claim.unsubscribe();
    }
  });

  it('starts a new run for a retry when the first run failed before the model read the message', async () => {
    const pubsub = new ControlledLeasePubSub();
    const ownerRuntime = new AgentThreadStreamRuntime();
    const senderRuntime = new AgentThreadStreamRuntime();
    const model = createTextStreamModel('owner response');
    let failNextRun = false;
    const ownerAgent = new Agent({
      id: 'retry-failed-owner',
      name: 'Retry Failed Owner',
      instructions: async () => {
        if (failNextRun) {
          failNextRun = false;
          throw new Error('owner preparation failed');
        }
        return 'Test';
      },
      model,
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'retry-failed-sender',
      name: 'Retry Failed Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const target = { resourceId: 'retry-failed-user', threadId: 'retry-failed-thread' };
    const attributes = { messageId: 'retry-failed-message', sourcePeerId: 'retry-failed-peer' };
    const subscription = await ownerRuntime.subscribeToThread(ownerAgent, target, pubsub);
    const claim = await ownerRuntime.claimThreadOwnership(ownerAgent, target, pubsub);
    // Raised only once the owner is claimed, so claiming the thread can still resolve
    // the owner's instructions.
    failNextRun = true;

    try {
      const firstSignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'run once and fail', attributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await expect(firstSignal.accepted).rejects.toThrow('owner preparation failed');

      // The model never read the message and no tool ran, so the retry is not a repeat.
      const retrySignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'run once and fail', attributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await expect(retrySignal.accepted).resolves.toMatchObject({ action: 'deliver' });
      await waitForCondition(() => (model.doStreamCalls ?? []).length === 1);
    } finally {
      claim.unsubscribe();
      subscription.unsubscribe();
    }
  });

  it('starts a new run for a retry when a queued run failed before the model read the message', async () => {
    const pubsub = new ControlledLeasePubSub();
    const ownerRuntime = new AgentThreadStreamRuntime();
    const senderRuntime = new AgentThreadStreamRuntime();
    const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel(
      'held owner response',
      'queued owner response',
    );
    let failNextRun = false;
    const ownerAgent = new Agent({
      id: 'retry-queued-failed-owner',
      name: 'Retry Queued Failed Owner',
      instructions: async () => {
        if (failNextRun) {
          failNextRun = false;
          throw new Error('queued owner preparation failed');
        }
        return 'Test';
      },
      model,
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'retry-queued-failed-sender',
      name: 'Retry Queued Failed Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const target = { resourceId: 'retry-queued-failed-user', threadId: 'retry-queued-failed-thread' };
    const holdAttributes = { messageId: 'retry-queued-failed-hold', sourcePeerId: 'retry-queued-failed-peer' };
    const attributes = { messageId: 'retry-queued-failed-message', sourcePeerId: 'retry-queued-failed-peer' };
    const subscription = await ownerRuntime.subscribeToThread(ownerAgent, target, pubsub);
    const claim = await ownerRuntime.claimThreadOwnership(ownerAgent, target, pubsub);

    try {
      // Hold the thread so the logical message under test is queued behind a run
      // rather than admitted directly.
      const holdSignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'hold the thread', attributes: holdAttributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await expect(holdSignal.accepted).resolves.toMatchObject({ action: 'deliver' });
      await waitForCondition(() => getStreamCount() === 1);

      const queuedSignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'queue then fail', attributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await expect(queuedSignal.accepted).resolves.toMatchObject({ action: 'deliver' });

      // The queued wake is the one that fails: arm the failing instructions once it
      // is queued and only the drain is left to run it.
      failNextRun = true;
      releaseFirst();
      await waitForCondition(() =>
        pubsub.publishedData.some(
          data => data?.type === 'run-failed' && data?.error === 'queued owner preparation failed',
        ),
      );

      // The model never read the message, so the retry runs it rather than resolve to
      // a run that already errored.
      const retrySignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'queue then fail', attributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await expect(retrySignal.accepted).resolves.toMatchObject({ action: 'deliver' });
      await waitForCondition(() => getStreamCount() === 2);
    } finally {
      releaseFirst();
      claim.unsubscribe();
      subscription.unsubscribe();
    }
  });

  itOnLease('lets a retry of a queued wake route when the drain cannot hand over the lease', async () => {
    const pubsub = new ControlledLeasePubSub();
    const ownerRuntime = new AgentThreadStreamRuntime();
    const senderRuntime = new AgentThreadStreamRuntime();
    const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel(
      'held owner response',
      'routed owner response',
    );
    const ownerAgent = new Agent({
      id: 'retry-drain-lease-owner',
      name: 'Retry Drain Lease Owner',
      instructions: 'Test',
      model,
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'retry-drain-lease-sender',
      name: 'Retry Drain Lease Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const target = { resourceId: 'retry-drain-lease-user', threadId: 'retry-drain-lease-thread' };
    const holdAttributes = { messageId: 'retry-drain-lease-hold', sourcePeerId: 'retry-drain-lease-peer' };
    const attributes = { messageId: 'retry-drain-lease-message', sourcePeerId: 'retry-drain-lease-peer' };
    const subscription = await ownerRuntime.subscribeToThread(ownerAgent, target, pubsub);
    const claim = await ownerRuntime.claimThreadOwnership(ownerAgent, target, pubsub);

    try {
      // Hold the thread so the logical message under test is queued behind a run.
      const holdSignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'hold the thread', attributes: holdAttributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await expect(holdSignal.accepted).resolves.toMatchObject({ action: 'deliver' });
      await waitForCondition(() => getStreamCount() === 1);

      const queuedSignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'queue then lose the lease', attributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await expect(queuedSignal.accepted).resolves.toMatchObject({ action: 'deliver' });

      // Only a SYNCHRONOUS throw reaches the drain's catch; an async provider
      // rejection is handled as a lease-lost handoff instead. The drain that
      // follows the held run performs the first lease transfer of this exchange.
      vi.spyOn(pubsub, 'transferLease').mockImplementationOnce(() => {
        throw new Error('lease backend down');
      });
      releaseFirst();
      await waitForCondition(() =>
        pubsub.publishedData.some(data => data?.type === 'run-failed' && data?.error === 'lease backend down'),
      );

      // The queued wake never started and is not retried from the queue, so its
      // identity must not keep claiming delivery: the retry has to route and run
      // instead of resolving to a wake that never happened.
      const retrySignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'queue then lose the lease', attributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await expect(retrySignal.accepted).resolves.toMatchObject({ action: 'deliver' });
      await waitForCondition(() => getStreamCount() === 2);
    } finally {
      releaseFirst();
      claim.unsubscribe();
      subscription.unsubscribe();
    }
  });

  itOnLease('keeps the cancellation of a draining wake when the drain cannot hand over the lease', async () => {
    const pubsub = new ControlledLeasePubSub();
    const ownerRuntime = new AgentThreadStreamRuntime();
    const senderRuntime = new AgentThreadStreamRuntime();
    const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel(
      'held cancel response',
      'cancelled drain response',
    );
    const ownerAgent = new Agent({
      id: 'cancel-drain-lease-owner',
      name: 'Cancel Drain Lease Owner',
      instructions: 'Test',
      model,
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'cancel-drain-lease-sender',
      name: 'Cancel Drain Lease Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const target = { resourceId: 'cancel-drain-lease-user', threadId: 'cancel-drain-lease-thread' };
    const holdAttributes = { messageId: 'cancel-drain-lease-hold', sourcePeerId: 'cancel-drain-lease-peer' };
    const attributes = { messageId: 'cancel-drain-lease-message', sourcePeerId: 'cancel-drain-lease-peer' };
    const subscription = await ownerRuntime.subscribeToThread(ownerAgent, target, pubsub);
    const claim = await ownerRuntime.claimThreadOwnership(ownerAgent, target, pubsub);

    try {
      // Hold the thread so the logical message under test is queued behind a run.
      const holdSignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'hold the thread', attributes: holdAttributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await expect(holdSignal.accepted).resolves.toMatchObject({ action: 'deliver' });
      await waitForCondition(() => getStreamCount() === 1);

      const queuedSignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'queue then cancel', attributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await expect(queuedSignal.accepted).resolves.toMatchObject({ action: 'deliver' });

      // The drain that follows the held run cancels the message it is about to
      // start and then loses the lease. Only a SYNCHRONOUS throw reaches the
      // drain's catch, so the cancellation must land synchronously with it.
      vi.spyOn(pubsub, 'transferLease').mockImplementationOnce(() => {
        // The queued part of the cancellation is synchronous; nothing waits on storage here.
        void ownerRuntime.cancelQueuedMessages(
          ownerAgent,
          { resourceId: target.resourceId, threadId: target.threadId, signalIds: [queuedSignal.signal.id] },
          pubsub,
        );
        throw new Error('lease backend down');
      });
      releaseFirst();
      await waitForCondition(() =>
        pubsub.publishedData.some(data => data?.type === 'run-failed' && data?.error === 'lease backend down'),
      );

      // The cancellation is the outcome the sender must observe: a retry of the
      // cancelled message is told it was cancelled rather than quietly starting
      // the turn the user cancelled.
      const retrySignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'queue then cancel', attributes },
        { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        pubsub,
      );
      await expect(retrySignal.accepted).rejects.toThrow('The accepted message was cancelled before it ran');
      expect(getStreamCount()).toBe(1);
    } finally {
      releaseFirst();
      claim.unsubscribe();
      subscription.unsubscribe();
    }
  });

  it.each(['released', 'expired', 'rejected'] as const)(
    'does not retain controls or execute a claim whose options are %s',
    async outcome => {
      const scope = { resourceId: 'claim-options', threadId: 'claim-options' };
      const topic = `agent.thread-stream.${encodeURIComponent(`${scope.resourceId}\u0000${scope.threadId}`)}`;
      const pubsub = new ControlledLeasePubSub();
      const model = createTextStreamModel('unused');
      const agent = new Agent({ id: 'claim-options', name: 'Options', instructions: 'Test', model, pubsub });
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      let entered!: () => void;
      const entering = new Promise<void>(resolve => {
        entered = resolve;
      });
      const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
      const claim = await agent.claimThreadOwnership({
        ...scope,
        streamOptions: async () => {
          entered();
          await gate;
          if (outcome === 'rejected') throw new Error('Options rejected');
          return {};
        },
      });
      const pending = agent.sendSignal({ type: 'user-message', contents: 'invalid claim' }, scope);
      void pending.accepted.catch(() => {});
      try {
        await entering;
        expect(pubsub.subscriberCount(topic)).toBe(1);
        if (outcome === 'released') claim.unsubscribe();
        if (outcome === 'expired') now.mockReturnValue(10000);
        release();
        await expect(pending.accepted).rejects.toThrow(
          outcome === 'released'
            ? 'owner was released'
            : outcome === 'expired'
              ? 'acceptance expired'
              : 'Options rejected',
        );
        expect(model.doStreamCalls).toHaveLength(0);
        expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined();
        claim.unsubscribe();
        await vi.waitFor(() => expect(pubsub.subscriberCount(topic)).toBe(0));
      } finally {
        release();
        claim.unsubscribe();
        now.mockRestore();
      }
    },
  );

  it.each(['released', 'failed'] as const)('cleans up claimed startup when control readiness is %s', async outcome => {
    const scope = { resourceId: 'claim-ready', threadId: 'claim-ready' };
    const topic = `agent.thread-stream.${encodeURIComponent(`${scope.resourceId}\u0000${scope.threadId}`)}`;
    const pubsub = new ControlledLeasePubSub();
    const model = createTextStreamModel('unused');
    const agent = new Agent({ id: 'claim-ready', name: 'Ready', instructions: 'Test', model, pubsub });
    const claim = await agent.claimThreadOwnership(scope);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let entered!: () => void;
    const entering = new Promise<void>(resolve => {
      entered = resolve;
    });
    const subscribe = pubsub.subscribe.bind(pubsub);
    vi.spyOn(pubsub, 'subscribe').mockImplementationOnce(async (topic, callback) => {
      await subscribe(topic, callback);
      entered();
      await gate;
      if (outcome === 'failed') throw new Error('Controls unavailable');
    });
    const pending = agent.sendSignal({ type: 'user-message', contents: 'claim input' }, scope);
    void pending.accepted.catch(() => {});
    try {
      await entering;
      expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined();
      if (outcome === 'released') claim.unsubscribe();
      release();
      await expect(pending.accepted).rejects.toThrow(
        outcome === 'released' ? 'owner was released' : 'Controls unavailable',
      );
      claim.unsubscribe();
      await vi.waitFor(() => expect(pubsub.subscriberCount(topic)).toBe(0));
      expect(model.doStreamCalls).toHaveLength(0);
    } finally {
      release();
      claim.unsubscribe();
    }
  });

  itOnLease('rejects claimed input waiting on a reserved run when the claim is released', async () => {
    const scope = { resourceId: 'claim-control-user', threadId: 'claim-control-thread' };
    const key = `${scope.resourceId}\u0000${scope.threadId}`;
    const topic = `agent.thread-stream.${encodeURIComponent(key)}`;
    const pubsub = new ControlledLeasePubSub();
    const model = createTextStreamModel('should not execute');
    const agent = new Agent({ id: 'claim-control', name: 'Claim control', instructions: 'Test', model, pubsub });
    const sender = new AgentThreadStreamRuntime();
    const claim = await agent.claimThreadOwnership(scope);
    let release!: () => void;
    pubsub.acquireLeaseWait = new Promise<void>(resolve => {
      release = resolve;
    });
    let entered!: () => void;
    const acquiring = new Promise<void>(resolve => {
      entered = resolve;
    });
    pubsub.onAcquireLease = entered;
    const first = agent.sendSignal({ type: 'user-message', contents: 'reserved claim startup' }, scope);
    void first.accepted.catch(() => {});
    try {
      await acquiring;
      const queued = sender.sendSignal(
        agent,
        { type: 'user-message', contents: 'claimant queued input' },
        {
          ...scope,
          ifIdle: { behavior: 'wake', requireClaimedOwner: true },
        },
        pubsub,
      );
      void queued.accepted.catch(() => {});
      // The input waits for the reserved run's first request, so it is not
      // acknowledged until that run is admitted here.
      await waitForCondition(() =>
        pubsub.publishedData.some(
          data => data?.type === 'idle-signal-enqueued' && data.signal?.contents === 'claimant queued input',
        ),
      );
      await pubsub.flush();
      expect(model.doStreamCalls).toHaveLength(0);
      claim.unsubscribe();
      release();
      await expect(first.accepted).rejects.toThrow('Claimed thread owner was released');
      // A released owner sends no reply, so the sender is refused when its acceptance window ends.
      await expect(queued.accepted).rejects.toThrow('Claimed thread owner did not accept signal');
      expect(await agent.cancelQueuedMessages({ ...scope, signalIds: [queued.signal.id] })).toEqual({
        cancelledSignalIds: [],
      });
      await vi.waitFor(() => expect(pubsub.subscriberCount(topic)).toBe(0));
      expect(pubsub.owners.get(key)).toBeUndefined();
      expect(model.doStreamCalls).toHaveLength(0);
    } finally {
      release();
      claim.unsubscribe();
      await first.accepted.catch(() => {});
    }
  });

  it('cancels idle input behind a background claimed run after releasing its claim', async () => {
    const scope = { resourceId: 'background-claim', threadId: 'background-claim' };
    const topic = `agent.thread-stream.${encodeURIComponent(`${scope.resourceId}\u0000${scope.threadId}`)}`;
    const pubsub = new ControlledLeasePubSub();
    const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first', 'cancelled');
    const agent = new Agent({ id: 'background-claim', name: 'Background', instructions: 'Test', model, pubsub });
    const sender = new AgentThreadStreamRuntime();
    const claim = await agent.claimThreadOwnership(scope);
    try {
      await agent.sendSignal({ type: 'user-message', contents: 'first claim input' }, scope).accepted;
      await vi.waitFor(() => expect(getStreamCount()).toBe(1));
      const queued = sender.sendSignal(
        agent,
        { type: 'user-message', contents: 'cancel queued claim input' },
        {
          ...scope,
          ifIdle: { behavior: 'wake', requireClaimedOwner: true },
        },
        pubsub,
      );
      await queued.accepted;
      claim.unsubscribe();
      await pubsub.publish(topic, {
        type: 'signals-cancelled',
        data: { type: 'signals-cancelled', signalIds: [queued.signal.id] },
      });
      await pubsub.flush();
      await nextTick();
      expect(await agent.cancelQueuedMessages({ ...scope, signalIds: [queued.signal.id] })).toEqual({
        cancelledSignalIds: [],
      });
      releaseFirst();
      await vi.waitFor(() => expect(pubsub.subscriberCount(topic)).toBe(0));
      expect(getStreamCount()).toBe(1);
      expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined();
      expect(pubsub.owners.get(`${scope.resourceId}\u0000${scope.threadId}`)).toBeUndefined();
    } finally {
      releaseFirst();
      claim.unsubscribe();
    }
  });

  it('preserves an acknowledged remote wake when the busy owner releases its claim', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const pubsub = new ControlledLeasePubSub();
    const ownerRuntime = new AgentThreadStreamRuntime();
    const senderRuntime = new AgentThreadStreamRuntime();
    const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel(
      'first owner response',
      'queued owner response',
    );
    const ownerAgent = new Agent({
      id: 'queued-admission-owner',
      name: 'Queued Admission Owner',
      instructions: 'Test',
      model,
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'queued-admission-sender',
      name: 'Queued Admission Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const subscription = await ownerRuntime.subscribeToThread(
      ownerAgent,
      { resourceId: 'queued-admission-user', threadId: 'queued-admission-thread' },
      pubsub,
    );
    const iterator = subscription.stream[Symbol.asyncIterator]();
    const firstRun = readNextRunWithParts(iterator);
    const claim = await ownerRuntime.claimThreadOwnership(
      ownerAgent,
      { resourceId: 'queued-admission-user', threadId: 'queued-admission-thread' },
      pubsub,
    );

    try {
      const firstSignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'start the first owner run' },
        {
          resourceId: 'queued-admission-user',
          threadId: 'queued-admission-thread',
          ifIdle: { behavior: 'wake', requireClaimedOwner: true },
        },
        pubsub,
      );
      await expect(firstSignal.accepted).resolves.toMatchObject({ action: 'deliver' });
      await waitForCondition(() => getStreamCount() === 1);

      const queuedSignal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'queue the second owner run' },
        {
          resourceId: 'queued-admission-user',
          threadId: 'queued-admission-thread',
          ifIdle: { behavior: 'wake', requireClaimedOwner: true },
        },
        pubsub,
      );
      await expect(queuedSignal.accepted).resolves.toMatchObject({ action: 'deliver' });
      expect(getStreamCount()).toBe(1);

      // Once accepted, queued work remains in flight even if the claim is released.
      claim.unsubscribe();
      now.mockReturnValue(10_000);
      releaseFirst();
      await firstRun;
      const queuedRun = await readNextRunWithParts(iterator);
      expect(queuedRun.value.text).toBe('queued owner response');
      expect(getStreamCount()).toBe(2);
    } finally {
      releaseFirst();
      now.mockRestore();
      claim.unsubscribe();
      subscription.unsubscribe();
    }
  });

  itOnLease('acknowledges a queued remote wake before a later lease handoff failure', async () => {
    const pubsub = new ControlledLeasePubSub();
    const ownerRuntime = new AgentThreadStreamRuntime();
    const senderRuntime = new AgentThreadStreamRuntime();
    const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel(
      'first owner response',
      'queued owner response',
    );
    const ownerAgent = new Agent({
      id: 'queued-lease-owner',
      name: 'Queued Lease Owner',
      instructions: 'Test',
      model,
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'queued-lease-sender',
      name: 'Queued Lease Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const subscription = await ownerRuntime.subscribeToThread(
      ownerAgent,
      { resourceId: 'queued-lease-user', threadId: 'queued-lease-thread' },
      pubsub,
    );
    const firstRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
    const claim = await ownerRuntime.claimThreadOwnership(
      ownerAgent,
      { resourceId: 'queued-lease-user', threadId: 'queued-lease-thread' },
      pubsub,
    );

    const firstSignal = senderRuntime.sendSignal(
      senderAgent,
      { type: 'user-message', contents: 'start the lease owner run' },
      {
        resourceId: 'queued-lease-user',
        threadId: 'queued-lease-thread',
        ifIdle: { behavior: 'wake', requireClaimedOwner: true },
      },
      pubsub,
    );
    await expect(firstSignal.accepted).resolves.toMatchObject({ action: 'deliver' });
    await waitForCondition(() => getStreamCount() === 1);

    const queuedSignal = senderRuntime.sendSignal(
      senderAgent,
      { type: 'user-message', contents: 'lose the lease before this run starts' },
      {
        resourceId: 'queued-lease-user',
        threadId: 'queued-lease-thread',
        ifIdle: { behavior: 'wake', requireClaimedOwner: true },
      },
      pubsub,
    );
    await expect(queuedSignal.accepted).resolves.toMatchObject({ action: 'deliver' });
    pubsub.denyLeaseTransfer = true;
    pubsub.denyLeaseAcquisition = true;
    releaseFirst();
    await firstRun;
    await waitForCondition(() =>
      pubsub.publishedData.some(
        data => data?.type === 'signal-enqueued' && data.signal?.contents === 'lose the lease before this run starts',
      ),
    );

    expect(getStreamCount()).toBe(1);

    claim.unsubscribe();
    subscription.unsubscribe();
  });

  itOnLease('does not forward a signal pinned to one run into the run that won the wake lease (#33465)', async () => {
    const pubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const agent = new Agent({
      id: 'pinned-lease-loser',
      name: 'Pinned Lease Loser',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    pubsub.denyLeaseAcquisition = true;
    const target = {
      resourceId: 'pinned-lease-user',
      threadId: 'pinned-lease-thread',
      ifIdle: { behavior: 'wake' as const },
    };

    const pinned = runtime.sendSignal(
      agent,
      { type: 'user-message', contents: 'meant for a finished run' },
      { ...target, runId: 'finished-run' },
      pubsub,
    );
    await expect(pinned.accepted).resolves.toEqual({ action: 'discard' });
    await pubsub.flush();
    expect(JSON.stringify(pubsub.publishedData)).not.toContain('meant for a finished run');

    const unpinned = runtime.sendSignal(agent, { type: 'user-message', contents: 'thread follow-up' }, target, pubsub);
    await expect(unpinned.accepted).resolves.toMatchObject({ action: 'deliver', runId: 'competing-run' });
  });

  itOnLease('still forwards an unpinned signal that joined a pinned wake which lost the lease (#33465)', async () => {
    const pubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const agent = new Agent({
      id: 'pinned-join-loser',
      name: 'Pinned Join Loser',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    let releaseAcquire!: () => void;
    let markAcquireStarted!: () => void;
    const acquireStarted = new Promise<void>(resolve => {
      markAcquireStarted = resolve;
    });
    pubsub.acquireLeaseWait = new Promise<void>(resolve => {
      releaseAcquire = resolve;
    });
    pubsub.onAcquireLease = markAcquireStarted;
    pubsub.denyLeaseAcquisition = true;
    const target = {
      resourceId: 'pinned-join-user',
      threadId: 'pinned-join-thread',
      ifIdle: { behavior: 'wake' as const },
    };

    const pinned = runtime.sendSignal(
      agent,
      { type: 'user-message', contents: 'meant for a finished run' },
      { ...target, runId: 'finished-run' },
      pubsub,
    );
    await acquireStarted;
    const joined = runtime.sendSignal(agent, { type: 'user-message', contents: 'joined follow-up' }, target, pubsub);
    releaseAcquire();

    await expect(pinned.accepted).resolves.toEqual({ action: 'discard' });
    await expect(joined.accepted).resolves.toMatchObject({ action: 'deliver', runId: 'competing-run' });
  });

  itOnLease(
    'discards a joined signal pinned to the reserved run when another run wins the lease (#33465)',
    async () => {
      const pubsub = new ControlledLeasePubSub();
      const runtime = new AgentThreadStreamRuntime();
      const agent = new Agent({
        id: 'pinned-joiner-loser',
        name: 'Pinned Joiner Loser',
        instructions: 'Test',
        model: createTextStreamModel('sender response'),
        pubsub,
      });
      let releaseAcquire!: () => void;
      let markAcquireStarted!: () => void;
      const acquireStarted = new Promise<void>(resolve => {
        markAcquireStarted = resolve;
      });
      pubsub.acquireLeaseWait = new Promise<void>(resolve => {
        releaseAcquire = resolve;
      });
      pubsub.onAcquireLease = markAcquireStarted;
      pubsub.denyLeaseAcquisition = true;
      const target = { resourceId: 'pinned-joiner-user', threadId: 'pinned-joiner-thread' };

      const wake = runtime.sendSignal(
        agent,
        { type: 'user-message', contents: 'reserve a run' },
        { ...target, ifIdle: { behavior: 'wake' as const, streamOptions: { runId: 'reserved-run' } } },
        pubsub,
      );
      await acquireStarted;
      const pinnedJoiner = runtime.sendSignal(
        agent,
        { type: 'user-message', contents: 'only for the reserved run' },
        { ...target, runId: 'reserved-run', ifIdle: { behavior: 'wake' as const } },
        pubsub,
      );
      releaseAcquire();

      await wake.accepted;
      await expect(pinnedJoiner.accepted).resolves.toEqual({ action: 'discard' });
      await pubsub.flush();
      expect(JSON.stringify(pubsub.publishedData)).not.toContain('only for the reserved run');
    },
  );

  itOnLease('keeps a joined signal pinned to the run a legacy retake owner names (#33465)', async () => {
    const pubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const agent = new Agent({
      id: 'pinned-joiner-legacy',
      name: 'Pinned Joiner Legacy',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    let releaseAcquire!: () => void;
    let markAcquireStarted!: () => void;
    const acquireStarted = new Promise<void>(resolve => {
      markAcquireStarted = resolve;
    });
    const acquireWait = new Promise<void>(resolve => {
      releaseAcquire = resolve;
    });
    pubsub.denyLeaseAcquisition = true;
    pubsub.acquireLease = async () => {
      markAcquireStarted();
      await acquireWait;
      return { acquired: false, owner: 'winning-run\u0000retake\u0000suffix' };
    };
    const target = { resourceId: 'pinned-joiner-legacy-user', threadId: 'pinned-joiner-legacy-thread' };

    const wake = runtime.sendSignal(
      agent,
      { type: 'user-message', contents: 'reserve winning-run' },
      { ...target, ifIdle: { behavior: 'wake' as const, streamOptions: { runId: 'winning-run' } } },
      pubsub,
    );
    await acquireStarted;
    const pinnedJoiner = runtime.sendSignal(
      agent,
      { type: 'user-message', contents: 'joiner for winning-run' },
      { ...target, runId: 'winning-run', ifIdle: { behavior: 'wake' as const } },
      pubsub,
    );
    releaseAcquire();

    await wake.accepted.catch(() => {});
    await expect(pinnedJoiner.accepted).resolves.not.toEqual({ action: 'discard' });
  });

  itOnLease(
    'forwards a pin holding the legacy marker to the lease owner token, not the bare pin (#33465)',
    async () => {
      const pubsub = new ControlledLeasePubSub();
      const runtime = new AgentThreadStreamRuntime();
      const agent = new Agent({
        id: 'pinned-marker-owner',
        name: 'Pinned Marker Owner',
        instructions: 'Test',
        model: createTextStreamModel('sender response'),
        pubsub,
      });
      const pinnedRun = 'ctl\u0000retake\u0000literal';
      const owner = `${pinnedRun}\u0000retake\u0000token`;
      pubsub.denyLeaseAcquisition = true;
      pubsub.acquireLease = async () => ({ acquired: false, owner });

      const pinned = runtime.sendSignal(
        agent,
        { type: 'user-message', contents: 'for the marker run' },
        {
          resourceId: 'pinned-marker-user',
          threadId: 'pinned-marker-thread',
          runId: pinnedRun,
          ifIdle: { behavior: 'wake' },
        },
        pubsub,
      );
      await pinned.accepted.catch(() => {});
      await pubsub.flush();
      const forwarded = (pubsub.publishedData as any[]).filter(
        d => d?.type === 'signal-enqueued' && JSON.stringify(d).includes('for the marker run'),
      );
      expect(forwarded.length).toBeGreaterThan(0);
      expect(forwarded.every(d => d.runId !== pinnedRun)).toBe(true);
    },
  );

  itOnLease(
    'addresses a legacy-matched pinned signal to the pinned run, not the literal lease owner (#33465)',
    async () => {
      const pubsub = new ControlledLeasePubSub();
      const runtime = new AgentThreadStreamRuntime();
      const agent = new Agent({
        id: 'pinned-literal-owner',
        name: 'Pinned Literal Owner',
        instructions: 'Test',
        model: createTextStreamModel('sender response'),
        pubsub,
      });
      const literalOwner = 'winning-run\u0000retake\u0000suffix';
      pubsub.denyLeaseAcquisition = true;
      pubsub.acquireLease = async () => ({ acquired: false, owner: literalOwner });

      const pinned = runtime.sendSignal(
        agent,
        { type: 'user-message', contents: 'for winning-run only' },
        {
          resourceId: 'pinned-literal-user',
          threadId: 'pinned-literal-thread',
          runId: 'winning-run',
          ifIdle: { behavior: 'wake' },
        },
        pubsub,
      );
      await pinned.accepted;
      await pubsub.flush();
      const forwarded = (pubsub.publishedData as any[]).filter(
        d => d?.type === 'signal-enqueued' && JSON.stringify(d).includes('for winning-run only'),
      );
      expect(forwarded.length).toBeGreaterThan(0);
      expect(forwarded.every(d => d.runId === 'winning-run')).toBe(true);
    },
  );

  it('matches a pinned signal against a legacy retake lease owner by its run (#33465)', async () => {
    const pubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const agent = new Agent({
      id: 'pinned-legacy-owner',
      name: 'Pinned Legacy Owner',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    pubsub.denyLeaseAcquisition = true;
    pubsub.acquireLease = async () => ({ acquired: false, owner: 'winning-run\u0000retake\u0000' });

    const pinned = runtime.sendSignal(
      agent,
      { type: 'user-message', contents: 'for the winning run' },
      {
        resourceId: 'pinned-legacy-user',
        threadId: 'pinned-legacy-thread',
        runId: 'winning-run',
        ifIdle: { behavior: 'wake' },
      },
      pubsub,
    );
    await expect(pinned.accepted).resolves.not.toEqual({ action: 'discard' });
  });

  it('forwards concurrent remote wakes when the claimed owner loses the execution lease', async () => {
    const pubsub = new ControlledLeasePubSub();
    const ownerRuntime = new AgentThreadStreamRuntime();
    const firstSenderRuntime = new AgentThreadStreamRuntime();
    const secondSenderRuntime = new AgentThreadStreamRuntime();
    let releaseAcquire!: () => void;
    let markAcquireStarted!: () => void;
    const ownerAgent = {
      id: 'initial-lease-loss-owner',
      stream: vi.fn(),
    } as unknown as Agent;
    const firstSenderAgent = new Agent({
      id: 'initial-lease-loss-sender-1',
      name: 'Initial Lease Loss Sender 1',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const secondSenderAgent = new Agent({
      id: 'initial-lease-loss-sender-2',
      name: 'Initial Lease Loss Sender 2',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const claim = await ownerRuntime.claimThreadOwnership(
      ownerAgent,
      { resourceId: 'initial-lease-loss-user', threadId: 'initial-lease-loss-thread' },
      pubsub,
    );
    pubsub.acquireLeaseWait = new Promise<void>(resolve => {
      releaseAcquire = resolve;
    });
    const acquireStarted = new Promise<void>(resolve => {
      markAcquireStarted = resolve;
    });
    pubsub.onAcquireLease = markAcquireStarted;
    pubsub.denyLeaseAcquisition = true;

    const firstSignal = firstSenderRuntime.sendSignal(
      firstSenderAgent,
      { type: 'user-message', contents: 'lose the initial lease' },
      {
        resourceId: 'initial-lease-loss-user',
        threadId: 'initial-lease-loss-thread',
        ifIdle: { behavior: 'wake', requireClaimedOwner: true },
      },
      pubsub,
    );
    const firstOutcome = firstSignal.accepted.then(
      value => ({ value }),
      error => ({ error: error instanceof Error ? error : new Error(String(error)) }),
    );
    await acquireStarted;

    const secondSignal = secondSenderRuntime.sendSignal(
      secondSenderAgent,
      { type: 'user-message', contents: 'queue behind the losing acquisition' },
      {
        resourceId: 'initial-lease-loss-user',
        threadId: 'initial-lease-loss-thread',
        ifIdle: { behavior: 'wake', requireClaimedOwner: true },
      },
      pubsub,
    );
    const secondOutcome = secondSignal.accepted.then(
      value => ({ value }),
      error => ({ error: error instanceof Error ? error : new Error(String(error)) }),
    );
    await new Promise(resolve => setTimeout(resolve, 25));
    releaseAcquire();

    const [firstResult, secondResult] = await Promise.all([firstOutcome, secondOutcome]);
    expect(firstResult).toMatchObject({ value: { action: 'deliver', runId: 'competing-run' } });
    expect(secondResult).toMatchObject({ value: { action: 'deliver' } });
    expect(ownerAgent.stream).not.toHaveBeenCalled();

    claim.unsubscribe();
  });

  itOnLease('discards a forwarded concurrent input from the losing claimed reservation', async () => {
    const pubsub = new ControlledLeasePubSub();
    const runtime = agentThreadStreamRuntime;
    const target = { resourceId: 'claim-replay-user', threadId: 'claim-replay-thread' };
    const key = `${target.resourceId}\u0000${target.threadId}`;
    const agent = new Agent({
      id: 'claim-replay-agent',
      name: 'Claim Replay Agent',
      instructions: 'Test',
      model: createTextStreamModel('ok'),
      pubsub,
    });
    const claim = await runtime.claimThreadOwnership(agent, target, pubsub);
    let releaseAcquire!: () => void;
    pubsub.acquireLeaseWait = new Promise<void>(resolve => (releaseAcquire = resolve));
    const acquireStarted = new Promise<void>(resolve => {
      pubsub.onAcquireLease = resolve;
    });
    try {
      const first = runtime.sendSignal(
        agent,
        { type: 'user-message', contents: 'first wake' },
        { ...target, ifIdle: { behavior: 'wake' } },
        pubsub,
      );
      await acquireStarted;

      const second = runtime.sendSignal(
        agent,
        { type: 'user-message', contents: 'concurrent replay marker' },
        target,
        pubsub,
      );

      pubsub.owners.set(key, 'real-successor');
      releaseAcquire();

      const [firstAccepted, secondAccepted] = await Promise.all([first.accepted, second.accepted]);
      expect(firstAccepted).toMatchObject({ action: 'deliver', runId: 'real-successor' });
      expect(secondAccepted).toMatchObject({ action: 'deliver', runId: 'real-successor' });
      expect(
        pubsub.publishedData.filter(
          data =>
            data?.type === 'signal-enqueued' && data.signal?.id === second.signal.id && data.runId === 'real-successor',
        ),
      ).toHaveLength(1);

      await pubsub.releaseLease(key, 'real-successor');
      expect(await pubsub.acquireLease(key, 'recovery-run')).toEqual({
        acquired: true,
        owner: 'recovery-run',
      });
      let finishRecovery!: () => void;
      const finished = new Promise<void>(resolve => (finishRecovery = resolve));
      await runtime.registerRun(
        agent,
        {
          runId: 'recovery-run',
          status: 'running',
          fullStream: (async function* () {})(),
          _waitUntilFinished: () => finished,
        } as any,
        { runId: 'recovery-run', memory: { resource: target.resourceId, thread: target.threadId } } as any,
        pubsub,
      );
      // The concurrent input was already forwarded to the real successor, so the
      // reservation's losing rollback must not leave a local copy behind.
      expect(runtime.drainPendingSignals('recovery-run', pubsub, 'pre-run')).toEqual([]);
      finishRecovery();
    } finally {
      releaseAcquire();
      claim.unsubscribe();
      runtime.resetForTests();
    }
  });

  itOnLease('discards the concurrent input when the claimed attempt settles blocked', async () => {
    const pubsub = new ControlledLeasePubSub();
    const runtime = agentThreadStreamRuntime;
    const target = { resourceId: 'claim-blocked-user', threadId: 'claim-blocked-thread' };
    const key = `${target.resourceId}\u0000${target.threadId}`;
    const agent = new Agent({
      id: 'claim-blocked-agent',
      name: 'Claim Blocked Agent',
      instructions: 'Test',
      model: createTextStreamModel('ok'),
      pubsub,
    });
    const claim = await runtime.claimThreadOwnership(agent, target, pubsub);
    let releaseAcquire!: () => void;
    pubsub.acquireLeaseWait = new Promise<void>(resolve => (releaseAcquire = resolve));
    const acquireStarted = new Promise<void>(resolve => {
      pubsub.onAcquireLease = resolve;
    });
    try {
      const first = runtime.sendSignal(
        agent,
        { type: 'user-message', contents: 'first wake' },
        { ...target, ifIdle: { behavior: 'wake' } },
        pubsub,
      );
      await acquireStarted;

      const second = runtime.sendSignal(agent, { type: 'user-message', contents: 'blocked marker' }, target, pubsub);

      claim.unsubscribe();
      releaseAcquire();

      const firstOutcome = await first.accepted.then(
        (value: unknown) => ({ value }),
        (error: unknown) => ({ error }),
      );
      expect(firstOutcome.error).toBeDefined();
      await expect(second.accepted).resolves.toMatchObject({ action: 'blocked' });
      expect(
        pubsub.publishedData.filter(data => data?.type === 'signal-enqueued' && data.signal?.id === second.signal.id),
      ).toEqual([]);

      expect(await pubsub.acquireLease(key, 'recovery-run')).toEqual({
        acquired: true,
        owner: 'recovery-run',
      });
      let finishRecovery!: () => void;
      const finished = new Promise<void>(resolve => (finishRecovery = resolve));
      await runtime.registerRun(
        agent,
        {
          runId: 'recovery-run',
          status: 'running',
          fullStream: (async function* () {})(),
          _waitUntilFinished: () => finished,
        } as any,
        { runId: 'recovery-run', memory: { resource: target.resourceId, thread: target.threadId } } as any,
        pubsub,
      );
      // A blocked outcome delivered nothing, and it acknowledged nothing as
      // delivered, so no local copy may survive for a later run to replay.
      expect(runtime.drainPendingSignals('recovery-run', pubsub, 'pre-run')).toEqual([]);
      finishRecovery();
    } finally {
      releaseAcquire();
      claim.unsubscribe();
      runtime.resetForTests();
    }
  });

  itOnLease(
    'keeps a later claimed attempt queuing its own concurrent input after a losing attempt cleaned up',
    async () => {
      const pubsub = new ControlledLeasePubSub();
      const runtime = agentThreadStreamRuntime;
      const target = { resourceId: 'claim-retain-user', threadId: 'claim-retain-thread' };
      const key = `${target.resourceId}\u0000${target.threadId}`;
      const agent = new Agent({
        id: 'claim-retain-agent',
        name: 'Claim Retain Agent',
        instructions: 'Test',
        model: createTextStreamModel('ok'),
        pubsub,
      });
      let releaseAcquire!: () => void;
      const firstClaim = await runtime.claimThreadOwnership(agent, target, pubsub);
      pubsub.acquireLeaseWait = new Promise<void>(resolve => (releaseAcquire = resolve));
      const firstAcquireStarted = new Promise<void>(resolve => {
        pubsub.onAcquireLease = resolve;
      });
      try {
        const first = runtime.sendSignal(
          agent,
          { type: 'user-message', contents: 'losing wake' },
          { ...target, ifIdle: { behavior: 'wake' } },
          pubsub,
        );
        await firstAcquireStarted;
        const second = runtime.sendSignal(agent, { type: 'user-message', contents: 'lost marker' }, target, pubsub);
        firstClaim.unsubscribe();
        releaseAcquire();
        await expect(second.accepted).resolves.toMatchObject({ action: 'blocked' });
        await first.accepted.catch(() => {});

        // A fresh claimed attempt must still be able to queue concurrent input
        // behind its own reservation and forward it exactly once.
        const secondClaim = await runtime.claimThreadOwnership(agent, target, pubsub);
        pubsub.acquireLeaseWait = new Promise<void>(resolve => (releaseAcquire = resolve));
        const secondAcquireStarted = new Promise<void>(resolve => {
          pubsub.onAcquireLease = resolve;
        });
        try {
          const third = runtime.sendSignal(
            agent,
            { type: 'user-message', contents: 'later wake' },
            { ...target, ifIdle: { behavior: 'wake' } },
            pubsub,
          );
          await secondAcquireStarted;
          const fourth = runtime.sendSignal(
            agent,
            { type: 'user-message', contents: 'retained marker' },
            target,
            pubsub,
          );

          pubsub.owners.set(key, 'second-successor');
          releaseAcquire();

          await expect(fourth.accepted).resolves.toMatchObject({
            action: 'deliver',
            runId: 'second-successor',
          });
          await third.accepted.catch(() => {});
          expect(
            pubsub.publishedData.filter(
              data =>
                data?.type === 'signal-enqueued' &&
                data.signal?.id === fourth.signal.id &&
                data.runId === 'second-successor',
            ),
          ).toHaveLength(1);

          await pubsub.releaseLease(key, 'second-successor');
          expect(await pubsub.acquireLease(key, 'recovery-run-2')).toEqual({
            acquired: true,
            owner: 'recovery-run-2',
          });
          let finishRecovery!: () => void;
          const finished = new Promise<void>(resolve => (finishRecovery = resolve));
          await runtime.registerRun(
            agent,
            {
              runId: 'recovery-run-2',
              status: 'running',
              fullStream: (async function* () {})(),
              _waitUntilFinished: () => finished,
            } as any,
            { runId: 'recovery-run-2', memory: { resource: target.resourceId, thread: target.threadId } } as any,
            pubsub,
          );
          expect(runtime.drainPendingSignals('recovery-run-2', pubsub, 'pre-run')).toEqual([]);
          finishRecovery();
        } finally {
          secondClaim.unsubscribe();
        }
      } finally {
        releaseAcquire();
        runtime.resetForTests();
      }
    },
  );

  itOnLease.each(['remote-newer', 'error-newer', 'error-own'] as const)(
    'overlapping reservations keep only the newer input when the losing attempt settles %s',
    async mode => {
      const pubsub = new ControlledLeasePubSub();
      const runtime = agentThreadStreamRuntime;
      const target = { resourceId: 'claim-overlap-user', threadId: 'claim-overlap-thread' };
      const key = `${target.resourceId}\u0000${target.threadId}`;
      const agent = new Agent({
        id: 'claim-overlap-agent',
        name: 'Claim Overlap Agent',
        instructions: 'Test',
        model: createTextStreamModel('ok'),
        pubsub,
      });
      const claim = await runtime.claimThreadOwnership(agent, target, pubsub);
      let releaseAcquire!: () => void;
      const acquireStarted = new Promise<void>(resolve => {
        pubsub.onAcquireLease = resolve;
      });
      pubsub.acquireLeaseWait = new Promise<void>(resolve => (releaseAcquire = resolve));
      const acquire = vi.spyOn(pubsub, 'acquireLease').mockImplementationOnce(async () => {
        pubsub.onAcquireLease?.();
        await pubsub.acquireLeaseWait;
        if (mode === 'remote-newer') return { acquired: false, owner: 'foreign-owner' };
        throw new Error('injected backend rejection');
      });
      try {
        const first = runtime.sendSignal(
          agent,
          { type: 'user-message', contents: 'old wake' },
          { ...target, ifIdle: { behavior: 'wake' } },
          pubsub,
        );
        const firstOutcome = first.accepted.then(
          (value: unknown) => ({ value }),
          (error: unknown) => ({ error }),
        );
        await acquireStarted;
        const oldRunId = runtime.getActiveThreadRunId(target, pubsub)!;

        let oldConcurrent: ReturnType<AgentThreadStreamRuntime['sendSignal']> | undefined;
        let newer: ReturnType<AgentThreadStreamRuntime['sendSignal']> | undefined;
        if (mode !== 'error-own') {
          oldConcurrent = runtime.sendSignal(
            agent,
            { type: 'user-message', contents: 'old input must not replay' },
            target,
            pubsub,
          );
          // A newer reservation replaces the old one before the old attempt
          // settles, so the old rollback's slot guard must not clean the queue.
          runtime.releaseThreadRunReservation(oldRunId, pubsub);
          await runtime.waitForCrossAgentThreadRun(
            agent,
            { runId: 'newer-run', memory: { resource: target.resourceId, thread: target.threadId } },
            pubsub,
          );
          newer = runtime.sendSignal(
            agent,
            { type: 'user-message', contents: 'newer input must survive' },
            target,
            pubsub,
          );
          await expect(newer.accepted).resolves.toMatchObject({ action: 'deliver', runId: 'newer-run' });
        } else {
          oldConcurrent = runtime.sendSignal(
            agent,
            { type: 'user-message', contents: 'rejected attempt input' },
            target,
            pubsub,
          );
        }

        if (mode === 'remote-newer') pubsub.owners.set(key, 'foreign-owner');
        releaseAcquire();

        const settled = await firstOutcome;
        if (mode === 'remote-newer') {
          expect(settled).toMatchObject({ value: { action: 'deliver', runId: 'foreign-owner' } });
        } else {
          expect(settled.error).toBeDefined();
        }
        await expect(oldConcurrent!.accepted).resolves.toMatchObject({
          action: mode === 'remote-newer' ? 'deliver' : 'blocked',
        });
        if (mode === 'remote-newer') {
          expect(
            pubsub.publishedData.filter(
              data =>
                data?.type === 'signal-enqueued' &&
                data.signal?.id === oldConcurrent!.signal.id &&
                data.runId === 'foreign-owner',
            ),
          ).toHaveLength(1);
        }

        if (mode !== 'error-own') {
          // Only the newer reservation's own input may reach the newer run; the
          // old attempt's input was acknowledged (forwarded or blocked) and must
          // not replay here.
          expect(runtime.getActiveThreadRunId(target, pubsub)).toBe('newer-run');
          expect(runtime.drainPendingSignals('newer-run', pubsub, 'pre-run').map(signal => signal.id)).toEqual([
            newer!.signal.id,
          ]);
          runtime.releaseThreadRunReservation('newer-run', pubsub);
        } else {
          expect(runtime.getActiveThreadRunId(target, pubsub)).toBeUndefined();
          await runtime.waitForCrossAgentThreadRun(
            agent,
            { runId: 'recovery-run', memory: { resource: target.resourceId, thread: target.threadId } },
            pubsub,
          );
          expect(runtime.drainPendingSignals('recovery-run', pubsub, 'pre-run')).toEqual([]);
          runtime.releaseThreadRunReservation('recovery-run', pubsub);
        }
      } finally {
        releaseAcquire();
        acquire.mockRestore();
        claim.unsubscribe();
        runtime.resetForTests();
      }
    },
  );

  it('does not start a claimed-owner run when lease acquisition completes after the admission deadline', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const pubsub = new ControlledLeasePubSub();
      const ownerRuntime = new AgentThreadStreamRuntime();
      const senderRuntime = new AgentThreadStreamRuntime();
      let releaseAcquire!: () => void;
      let markAcquireStarted!: () => void;
      const ownerAgent = {
        id: 'expired-admission-owner',
        stream: vi.fn(),
      } as unknown as Agent;
      const senderAgent = new Agent({
        id: 'expired-admission-sender',
        name: 'Expired Admission Sender',
        instructions: 'Test',
        model: createTextStreamModel('sender response'),
        pubsub,
      });
      const claim = await ownerRuntime.claimThreadOwnership(
        ownerAgent,
        { resourceId: 'expired-admission-user', threadId: 'expired-admission-thread' },
        pubsub,
      );
      pubsub.acquireLeaseWait = new Promise<void>(resolve => {
        releaseAcquire = resolve;
      });
      const acquireStarted = new Promise<void>(resolve => {
        markAcquireStarted = resolve;
      });
      pubsub.onAcquireLease = markAcquireStarted;

      const signal = senderRuntime.sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'expire while acquiring the lease' },
        {
          resourceId: 'expired-admission-user',
          threadId: 'expired-admission-thread',
          ifIdle: { behavior: 'wake', requireClaimedOwner: true },
        },
        pubsub,
      );
      await acquireStarted;
      now.mockReturnValue(6_001);
      releaseAcquire();

      await expect(signal.accepted).rejects.toThrow('acceptance expired');
      expect(ownerAgent.stream).not.toHaveBeenCalled();
      expect(pubsub.owners.get('expired-admission-user\u0000expired-admission-thread')).toBeUndefined();

      claim.unsubscribe();
    } finally {
      now.mockRestore();
    }
  });

  it('uses the thread lease to fence simultaneous claimed owners before acknowledging delivery', async () => {
    const pubsub = new ControlledLeasePubSub();
    const firstRuntime = new AgentThreadStreamRuntime();
    const secondRuntime = new AgentThreadStreamRuntime();
    const senderRuntime = new AgentThreadStreamRuntime();
    let streamCount = 0;
    const createCountingModel = (responseText: string) =>
      new MockLanguageModelV2({
        doStream: async () => {
          streamCount += 1;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'response-metadata', id: responseText, modelId: 'mock-model-id', timestamp: new Date(0) },
              { type: 'text-start', id: 'text-1' },
              { type: 'text-delta', id: 'text-1', delta: responseText },
              { type: 'text-end', id: 'text-1' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              },
            ]),
          };
        },
      });
    const firstAgent = new Agent({
      id: 'simultaneous-owner-1',
      name: 'Simultaneous Owner 1',
      instructions: 'Test',
      model: createCountingModel('first owner response'),
      pubsub,
    });
    const secondAgent = new Agent({
      id: 'simultaneous-owner-2',
      name: 'Simultaneous Owner 2',
      instructions: 'Test',
      model: createCountingModel('second owner response'),
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'simultaneous-owner-sender',
      name: 'Simultaneous Owner Sender',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });

    const firstSubscription = await firstRuntime.subscribeToThread(
      firstAgent,
      { resourceId: 'simultaneous-user', threadId: 'simultaneous-thread' },
      pubsub,
    );
    const secondSubscription = await secondRuntime.subscribeToThread(
      secondAgent,
      { resourceId: 'simultaneous-user', threadId: 'simultaneous-thread' },
      pubsub,
    );
    const [firstClaim, secondClaim] = await Promise.all([
      firstRuntime.claimThreadOwnership(
        firstAgent,
        { resourceId: 'simultaneous-user', threadId: 'simultaneous-thread' },
        pubsub,
      ),
      secondRuntime.claimThreadOwnership(
        secondAgent,
        { resourceId: 'simultaneous-user', threadId: 'simultaneous-thread' },
        pubsub,
      ),
    ]);
    expect([firstClaim.claimed, secondClaim.claimed].filter(Boolean)).toHaveLength(1);
    const ownerSubscription = firstClaim.claimed ? firstSubscription : secondSubscription;
    const nextRun = readNextRunWithParts(ownerSubscription.stream[Symbol.asyncIterator]());

    const signalResult = senderRuntime.sendSignal(
      senderAgent,
      { type: 'user-message', contents: 'wake exactly one claimed owner' },
      {
        resourceId: 'simultaneous-user',
        threadId: 'simultaneous-thread',
        ifIdle: { behavior: 'wake', requireClaimedOwner: true },
      },
      pubsub,
    );

    await expect(signalResult.accepted).resolves.toMatchObject({ action: 'deliver' });
    await nextRun;
    expect(streamCount).toBe(1);

    firstClaim.unsubscribe();
    secondClaim.unsubscribe();
    firstSubscription.unsubscribe();
    secondSubscription.unsubscribe();
  });

  it('encodes reserved characters in advertised thread peer IDs', async () => {
    const pubsub = new EventEmitterPubSub();
    const ownerAgent = new Agent({
      id: 'discoverable-agent',
      name: 'Discoverable Agent',
      instructions: 'Test',
      model: createTextStreamModel('discoverable response'),
      pubsub,
    });
    const discoveryAgent = new Agent({
      id: 'discovery-agent',
      name: 'Discovery Agent',
      instructions: 'Test',
      model: createTextStreamModel('discovery response'),
      pubsub,
    });

    const claim = await ownerAgent.claimThreadOwnership({
      resourceId: 'discoverable:resource',
      threadId: 'discoverable/thread',
      peer: {
        label: 'Discoverable peer',
        metadata: { mode: 'build' },
      },
    });

    const peers = await discoveryAgent.discoverThreadPeers();

    expect(peers).toEqual([
      expect.objectContaining({
        id: 'discoverable-agent:discoverable%3Aresource:discoverable%2Fthread',
        agentId: 'discoverable-agent',
        resourceId: 'discoverable:resource',
        threadId: 'discoverable/thread',
        label: 'Discoverable peer',
        metadata: { mode: 'build' },
      }),
    ]);
    expect(peers[0]?.discoveredAt).toBeInstanceOf(Date);

    claim.unsubscribe();
  });

  it('clears the per-request discovery reply topic once discovery settles', async () => {
    const cleared: string[] = [];
    class RecordingPubSub extends EventEmitterPubSub {
      override async clearTopic(topic: string): Promise<void> {
        cleared.push(topic);
      }
    }
    const pubsub = new RecordingPubSub();
    const discoveryAgent = new Agent({
      id: 'reply-topic-discovery-agent',
      name: 'Reply Topic Discovery Agent',
      instructions: 'Test',
      model: createTextStreamModel('discovery response'),
      pubsub,
    });

    await discoveryAgent.discoverThreadPeers({ timeoutMs: 10 });
    // releaseReplyTopic is fire-and-forget; let its unsubscribe → clearTopic chain flush.
    await new Promise(resolve => setTimeout(resolve, 0));

    // On persistent brokers the reply stream would otherwise outlive the
    // request forever — every discovery must drop its own reply topic.
    expect(cleared).toEqual([expect.stringMatching(/^agent\.thread-peer-discovery\./)]);
  });

  it('clears the owner-discovery and idle-acceptance reply topics after a claimed-owner wake', async () => {
    const cleared: string[] = [];
    class RecordingPubSub extends EventEmitterPubSub {
      override async clearTopic(topic: string): Promise<void> {
        cleared.push(topic);
      }
    }
    const pubsub = new RecordingPubSub();
    const ownerRuntime = agentThreadStreamRuntime;
    const senderRuntime = new AgentThreadStreamRuntime();
    const ownerAgent = new Agent({
      id: 'reply-topic-owner-agent',
      name: 'Reply Topic Owner Agent',
      instructions: 'Test',
      model: createTextStreamModel('owner response'),
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'reply-topic-sender-agent',
      name: 'Reply Topic Sender Agent',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const target = { resourceId: 'reply-topic-user', threadId: 'reply-topic-thread' };

    const subscription = await ownerRuntime.subscribeToThread(ownerAgent, target, pubsub);
    const nextRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
    const claim = await ownerRuntime.claimThreadOwnership(ownerAgent, target, pubsub);
    expect(claim.claimed).toBe(true);

    const signalResult = senderRuntime.sendSignal(
      senderAgent,
      { type: 'user-message', contents: 'wake the owner' },
      { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
      pubsub,
    );
    await expect(signalResult.accepted).resolves.toMatchObject({ action: 'deliver' });
    await nextRun;

    // Both per-request reply topics must be dropped once their round trips
    // settle — on persistent brokers each would otherwise leak a stream.
    await waitForCondition(
      () =>
        cleared.some(topic => topic.startsWith('agent.thread-owner-discovery.')) &&
        cleared.some(topic => topic.includes('.idle-acceptance.')),
    );

    claim.unsubscribe();
    subscription.unsubscribe();
  });

  it('delivers a claimed-owner wake when the owner answers discovery after the first attempt window', async () => {
    class SlowDiscoveryPubSub extends EventEmitterPubSub {
      override async publish(...args: Parameters<EventEmitterPubSub['publish']>): Promise<void> {
        const [topic, event] = args;
        if (
          topic === 'agent.thread-owner-discovery' &&
          (event.data as { type?: string } | undefined)?.type === 'thread-owner-request'
        ) {
          await new Promise(resolve => setTimeout(resolve, 150));
        }
        return super.publish(...args);
      }
    }
    const pubsub = new SlowDiscoveryPubSub();
    const ownerRuntime = agentThreadStreamRuntime;
    const senderRuntime = new AgentThreadStreamRuntime();
    const ownerAgent = new Agent({
      id: 'slow-discovery-owner-agent',
      name: 'Slow Discovery Owner Agent',
      instructions: 'Test',
      model: createTextStreamModel('owner response'),
      pubsub,
    });
    const senderAgent = new Agent({
      id: 'slow-discovery-sender-agent',
      name: 'Slow Discovery Sender Agent',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });
    const target = { resourceId: 'slow-discovery-user', threadId: 'slow-discovery-thread' };

    const subscription = await ownerRuntime.subscribeToThread(ownerAgent, target, pubsub);
    const nextRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
    const claim = await ownerRuntime.claimThreadOwnership(ownerAgent, target, pubsub);
    expect(claim.claimed).toBe(true);

    const signalResult = senderRuntime.sendSignal(
      senderAgent,
      { type: 'user-message', contents: 'wake the slow owner' },
      { ...target, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
      pubsub,
    );
    await expect(signalResult.accepted).resolves.toMatchObject({ action: 'deliver' });
    await nextRun;

    claim.unsubscribe();
    subscription.unsubscribe();
  });

  it('paces claimed-owner discovery retries when pubsub publish fails immediately', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let discoveryRequests = 0;
      class FailingDiscoveryPubSub extends EventEmitterPubSub {
        override async publish(...args: Parameters<EventEmitterPubSub['publish']>): Promise<void> {
          const [topic, event] = args;
          if (
            topic === 'agent.thread-owner-discovery' &&
            (event.data as { type?: string } | undefined)?.type === 'thread-owner-request'
          ) {
            discoveryRequests++;
            throw new Error('pubsub unavailable');
          }
          return super.publish(...args);
        }
      }
      const pubsub = new FailingDiscoveryPubSub();
      const senderAgent = new Agent({
        id: 'failing-discovery-sender-agent',
        name: 'Failing Discovery Sender Agent',
        instructions: 'Test',
        model: createTextStreamModel('sender response'),
        pubsub,
      });

      const signalResult = new AgentThreadStreamRuntime().sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'wake nobody' },
        {
          resourceId: 'failing-discovery-user',
          threadId: 'failing-discovery-thread',
          ifIdle: { behavior: 'wake', requireClaimedOwner: true },
        },
        pubsub,
      );
      // The whole message survives storage and display: no NUL from the internal thread key.
      const rejected = expect(signalResult.accepted).rejects.toThrow(
        'No claimed thread owner responded for thread failing-discovery-thread (resource failing-discovery-user) within 1000ms',
      );
      await vi.advanceTimersByTimeAsync(1_100);
      await rejected;
      // Requests at 0, 100, 300 and 700ms; the next backoff (800ms) would pass the 1s deadline.
      expect(discoveryRequests).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops claimed-owner discovery retries at the deadline when timers fire a millisecond early', async () => {
    // Node checks timers against a cached loop clock, so a timer can run just before
    // Date.now() reaches its due time. That must not buy an extra request at the deadline.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const fakeSetTimeout = globalThis.setTimeout;
    try {
      globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
        fakeSetTimeout(callback, ms && ms > 1 ? ms - 1 : ms, ...args)) as typeof setTimeout;

      let discoveryRequests = 0;
      class FailingDiscoveryPubSub extends EventEmitterPubSub {
        override async publish(...args: Parameters<EventEmitterPubSub['publish']>): Promise<void> {
          const [topic, event] = args;
          if (
            topic === 'agent.thread-owner-discovery' &&
            (event.data as { type?: string } | undefined)?.type === 'thread-owner-request'
          ) {
            discoveryRequests++;
            throw new Error('pubsub unavailable');
          }
          return super.publish(...args);
        }
      }
      const pubsub = new FailingDiscoveryPubSub();
      const senderAgent = new Agent({
        id: 'early-timer-sender-agent',
        name: 'Early Timer Sender Agent',
        instructions: 'Test',
        model: createTextStreamModel('sender response'),
        pubsub,
      });

      const signalResult = new AgentThreadStreamRuntime().sendSignal(
        senderAgent,
        { type: 'user-message', contents: 'wake nobody' },
        {
          resourceId: 'early-timer-user',
          threadId: 'early-timer-thread',
          ifIdle: { behavior: 'wake', requireClaimedOwner: true },
        },
        pubsub,
      );
      const rejected = expect(signalResult.accepted).rejects.toThrow('No claimed thread owner responded');
      await vi.advanceTimersByTimeAsync(1_100);
      await rejected;
      expect(discoveryRequests).toBe(4);
    } finally {
      // Put the fake clock's own setTimeout back before uninstalling it. Uninstalling over a
      // replaced global leaves the dead fake setTimeout in place for later files in a shared worker.
      globalThis.setTimeout = fakeSetTimeout;
      vi.useRealTimers();
    }
  });

  it('escapes NUL characters inside ids in thread-owner errors', async () => {
    const pubsub = new EventEmitterPubSub();
    const senderAgent = new Agent({
      id: 'nul-id-sender-agent',
      name: 'NUL Id Sender Agent',
      instructions: 'Test',
      model: createTextStreamModel('sender response'),
      pubsub,
    });

    const signalResult = new AgentThreadStreamRuntime().sendSignal(
      senderAgent,
      { type: 'user-message', contents: 'wake nobody' },
      {
        resourceId: 'nul\0user',
        threadId: 'nul\0thread',
        ifIdle: { behavior: 'wake', requireClaimedOwner: true },
      },
      pubsub,
    );
    const error = await signalResult.accepted.then(
      () => undefined,
      (error: Error) => error,
    );
    expect(error?.message).toBe('No claimed thread owner responded for thread nul\\0user\\0nul\\0thread within 1000ms');
    expect(error?.message).not.toContain('\0');
  });

  it('clears the owner-discovery reply topic when discovery times out without an owner', async () => {
    const cleared: string[] = [];
    class RecordingPubSub extends EventEmitterPubSub {
      override async clearTopic(topic: string): Promise<void> {
        cleared.push(topic);
      }
    }
    const pubsub = new RecordingPubSub();
    const agent = new Agent({
      id: 'reply-topic-timeout-agent',
      name: 'Reply Topic Timeout Agent',
      instructions: 'Test',
      model: createTextStreamModel('must not run'),
      pubsub,
    });

    const result = agent.sendSignal(
      { type: 'user-message', contents: 'nobody home' },
      {
        resourceId: 'reply-topic-timeout-resource',
        threadId: 'reply-topic-timeout-thread',
        ifIdle: { behavior: 'wake', requireClaimedOwner: true },
      },
    );

    await expect(result.accepted).rejects.toThrow('No claimed thread owner responded');
    await waitForCondition(() => cleared.some(topic => topic.startsWith('agent.thread-owner-discovery.')));
  });

  it('skips the discovery request and re-releases the reply topic when subscribe finishes after the timeout', async () => {
    const cleared: string[] = [];
    const publishedTypes: string[] = [];
    let releaseSubscribe!: () => void;
    const subscribeGate = new Promise<void>(resolve => {
      releaseSubscribe = resolve;
    });
    class GatedSubscribePubSub extends EventEmitterPubSub {
      override async subscribe(topic: string, cb: EventCallback): Promise<void> {
        // Hold the per-request reply-topic subscribe past the discovery timeout.
        if (topic.startsWith('agent.thread-peer-discovery.')) await subscribeGate;
        return super.subscribe(topic, cb);
      }
      override async publish(topic: string, event: any): Promise<void> {
        publishedTypes.push(event.data?.type);
        return super.publish(topic, event);
      }
      override async clearTopic(topic: string): Promise<void> {
        cleared.push(topic);
      }
    }
    const pubsub = new GatedSubscribePubSub();
    const agent = new Agent({
      id: 'late-subscribe-discovery-agent',
      name: 'Late Subscribe Discovery Agent',
      instructions: 'Test',
      model: createTextStreamModel('discovery response'),
      pubsub,
    });

    await agent.discoverThreadPeers({ timeoutMs: 10 });
    expect(cleared).toEqual([expect.stringMatching(/^agent\.thread-peer-discovery\./)]);

    releaseSubscribe();
    await new Promise(resolve => setTimeout(resolve, 0));

    // The late subscribe must not publish the request (replies would recreate
    // the released reply stream) and must release the reply topic again, since
    // its callback attached after the first release.
    expect(publishedTypes).not.toContain('thread-peer-request');
    expect(cleared).toEqual([
      expect.stringMatching(/^agent\.thread-peer-discovery\./),
      expect.stringMatching(/^agent\.thread-peer-discovery\./),
    ]);
    expect(cleared[0]).toBe(cleared[1]);
  });

  it('updates advertised peer metadata without replacing thread ownership', async () => {
    const pubsub = new EventEmitterPubSub();
    const ownerAgent = new Agent({
      id: 'updatable-peer-agent',
      name: 'Updatable Peer Agent',
      instructions: 'Test',
      model: createTextStreamModel('owner response'),
      pubsub,
    });
    const discoveryAgent = new Agent({
      id: 'peer-discovery-agent',
      name: 'Peer Discovery Agent',
      instructions: 'Test',
      model: createTextStreamModel('discovery response'),
      pubsub,
    });
    const target = { resourceId: 'updatable-resource', threadId: 'updatable-thread' };
    const claim = await ownerAgent.claimThreadOwnership({
      ...target,
      peer: { label: 'Mastra', title: 'Initial title', metadata: { mode: 'build' } },
    });

    expect(
      ownerAgent.updateThreadPeerAdvertisement({
        ...target,
        peer: { title: 'Renamed thread', metadata: { mode: 'review' } },
      }),
    ).toBe(true);
    expect(discoveryAgent.updateThreadPeerAdvertisement({ ...target, peer: { title: 'Unauthorized rename' } })).toBe(
      false,
    );

    await expect(discoveryAgent.discoverThreadPeers()).resolves.toEqual([
      expect.objectContaining({
        id: 'updatable-peer-agent:updatable-resource:updatable-thread',
        label: 'Mastra',
        title: 'Renamed thread',
        metadata: { mode: 'review' },
      }),
    ]);

    expect(ownerAgent.updateThreadPeerAdvertisement({ ...target, peer: { metadata: undefined } })).toBe(true);
    const peersAfterClearingMetadata = await discoveryAgent.discoverThreadPeers();
    expect(peersAfterClearingMetadata).toEqual([
      expect.objectContaining({
        id: 'updatable-peer-agent:updatable-resource:updatable-thread',
        label: 'Mastra',
        title: 'Renamed thread',
      }),
    ]);
    expect(peersAfterClearingMetadata[0]?.metadata).toBeUndefined();

    claim.unsubscribe();
    await expect(discoveryAgent.discoverThreadPeers({ timeoutMs: 10 })).resolves.toEqual([]);
  });

  it('settles peer discovery without waiting for pubsub unsubscribe', async () => {
    const pubsub = new HangingUnsubscribePubSub();
    const agent = new Agent({
      id: 'hanging-unsubscribe-agent',
      name: 'Hanging Unsubscribe Agent',
      instructions: 'Test',
      model: createTextStreamModel('unused'),
      pubsub,
    });

    await expect(
      withTimeout(agent.discoverThreadPeers({ timeoutMs: 10 }), 'Peer discovery waited for unsubscribe', 100),
    ).resolves.toEqual([]);
  });

  it('closes peer discovery on time when the wall clock steps back while it listens', async () => {
    const agent = new Agent({
      id: 'clock-step-agent',
      name: 'Clock Step Agent',
      instructions: 'Test',
      model: createTextStreamModel('unused'),
      pubsub: new EventEmitterPubSub(),
    });
    const realNow = Date.now.bind(Date);
    let shift = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + shift);
    // While discovery listens, the wall clock steps back an hour, as after an NTP correction.
    setTimeout(() => (shift = -3_600_000), 20);
    try {
      await expect(
        withTimeout(agent.discoverThreadPeers({ timeoutMs: 50 }), 'Peer discovery outlived its window', 2_000),
      ).resolves.toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  it('rejects an idle wake that requires an unavailable claimed owner', async () => {
    const pubsub = new EventEmitterPubSub();
    const agent = new Agent({
      id: 'required-owner-agent',
      name: 'Required Owner Agent',
      instructions: 'Test',
      model: createTextStreamModel('must not run'),
      pubsub,
    });

    const result = agent.sendSignal(
      { type: 'user-message', contents: 'deliver remotely' },
      {
        resourceId: 'required-owner-resource',
        threadId: 'required-owner-thread',
        ifIdle: { behavior: 'wake', requireClaimedOwner: true },
      },
    );

    await expect(result.accepted).rejects.toThrow('No claimed thread owner responded');
    expect(
      agent.getActiveThreadRunId({ resourceId: 'required-owner-resource', threadId: 'required-owner-thread' }),
    ).toBe(undefined);
  });

  it('rejects every concurrent idle wake when claimed-owner discovery times out', async () => {
    const pubsub = new EventEmitterPubSub();
    const agent = new Agent({
      id: 'concurrent-required-owner-agent',
      name: 'Concurrent Required Owner Agent',
      instructions: 'Test',
      model: createTextStreamModel('must not run'),
      pubsub,
    });

    const firstSignal = agent.sendSignal(
      { type: 'user-message', contents: 'first remote delivery' },
      {
        resourceId: 'concurrent-required-owner-resource',
        threadId: 'concurrent-required-owner-thread',
        ifIdle: { behavior: 'wake', requireClaimedOwner: true },
      },
    );
    const secondSignal = agent.sendSignal(
      { type: 'user-message', contents: 'second remote delivery' },
      {
        resourceId: 'concurrent-required-owner-resource',
        threadId: 'concurrent-required-owner-thread',
        ifIdle: { behavior: 'wake' },
      },
    );

    const outcomes = await Promise.allSettled([firstSignal.accepted, secondSignal.accepted]);
    expect(outcomes).toHaveLength(2);
    for (const outcome of outcomes) {
      expect(outcome.status).toBe('rejected');
      if (outcome.status === 'rejected') {
        expect(outcome.reason).toEqual(
          expect.objectContaining({ message: expect.stringContaining('No claimed thread owner responded') }),
        );
      }
    }
  });

  it('does not answer ownership discovery after a claim is synchronously released', async () => {
    const pubsub = new RetainedAsyncCallbackPubSub();
    const firstRuntime = new AgentThreadStreamRuntime();
    const secondRuntime = new AgentThreadStreamRuntime();
    const firstAgent = new Agent({
      id: 'released-owner-agent',
      name: 'Released Owner Agent',
      instructions: 'Test',
      model: createTextStreamModel('first owner response'),
      pubsub,
    });
    const secondAgent = new Agent({
      id: 'replacement-owner-agent',
      name: 'Replacement Owner Agent',
      instructions: 'Test',
      model: createTextStreamModel('second owner response'),
      pubsub,
    });

    const firstClaim = await firstRuntime.claimThreadOwnership(
      firstAgent,
      { resourceId: 'released-owner-user', threadId: 'released-owner-thread' },
      pubsub,
    );
    const secondClaimPromise = secondRuntime.claimThreadOwnership(
      secondAgent,
      { resourceId: 'released-owner-user', threadId: 'released-owner-thread' },
      pubsub,
    );
    firstClaim.unsubscribe();

    const secondClaim = await secondClaimPromise;
    expect(secondClaim.claimed).toBe(true);
    secondClaim.unsubscribe();
  });

  it('keeps only one active same-runtime claim across concurrent replacements with distinct peer IDs', async () => {
    const pubsub = new RetainedAsyncCallbackPubSub();
    const runtime = new AgentThreadStreamRuntime();
    const agent = new Agent({
      id: 'concurrent-peer-owner-agent',
      name: 'Concurrent Peer Owner Agent',
      instructions: 'Test',
      model: createTextStreamModel('owner response'),
      pubsub,
    });
    const target = { resourceId: 'concurrent-peer-resource', threadId: 'concurrent-peer-thread' };

    const [firstClaim, secondClaim] = await Promise.all([
      runtime.claimThreadOwnership(agent, { ...target, peer: { id: 'first-custom-peer' } }, pubsub),
      runtime.claimThreadOwnership(agent, { ...target, peer: { id: 'second-custom-peer' } }, pubsub),
    ]);

    expect(firstClaim.claimed).toBe(true);
    expect(secondClaim.claimed).toBe(true);
    const peers = await runtime.discoverThreadPeers({ timeoutMs: 10 }, pubsub);
    expect(peers).toHaveLength(1);

    const displacedClaim = peers[0]?.id === 'first-custom-peer' ? secondClaim : firstClaim;
    const activeClaim = peers[0]?.id === 'first-custom-peer' ? firstClaim : secondClaim;
    displacedClaim.unsubscribe();
    await expect(runtime.discoverThreadPeers({ timeoutMs: 10 }, pubsub)).resolves.toHaveLength(1);
    activeClaim.unsubscribe();
  });

  it('keeps only one active same-runtime owner callback across concurrent peerless replacements', async () => {
    const pubsub = new RetainedAsyncCallbackPubSub();
    const runtime = new AgentThreadStreamRuntime();
    const firstAgent = new Agent({
      id: 'first-concurrent-owner-agent',
      name: 'First Concurrent Owner Agent',
      instructions: 'Test',
      model: createTextStreamModel('first owner response'),
      pubsub,
    });
    const secondAgent = new Agent({
      id: 'second-concurrent-owner-agent',
      name: 'Second Concurrent Owner Agent',
      instructions: 'Test',
      model: createTextStreamModel('second owner response'),
      pubsub,
    });
    const firstStream = vi.spyOn(firstAgent, 'stream');
    const secondStream = vi.spyOn(secondAgent, 'stream');
    const target = { resourceId: 'concurrent-owner-resource', threadId: 'concurrent-owner-thread' };

    const claims = await Promise.all([
      runtime.claimThreadOwnership(firstAgent, { ...target, peer: false }, pubsub),
      runtime.claimThreadOwnership(secondAgent, { ...target, peer: false }, pubsub),
    ]);
    const sender = new Agent({
      id: 'concurrent-owner-sender',
      name: 'Concurrent Owner Sender',
      instructions: 'Test',
      model: createTextStreamModel('unused'),
      pubsub,
    });

    await expect(
      sender.sendSignal(
        { type: 'user-message', contents: 'wake active owner' },
        {
          ...target,
          ifIdle: { behavior: 'wake', requireClaimedOwner: true },
        },
      ).accepted,
    ).resolves.toMatchObject({ action: 'deliver' });
    await pubsub.flush();
    await waitForCondition(() => firstStream.mock.calls.length + secondStream.mock.calls.length > 0);
    expect(firstStream.mock.calls.length + secondStream.mock.calls.length).toBe(1);

    claims.forEach(claim => claim.unsubscribe());
  });

  it('does not claim thread ownership when another runtime already owns the thread', async () => {
    const pubsub = new EventEmitterPubSub();
    const firstRuntime = new AgentThreadStreamRuntime();
    const secondRuntime = new AgentThreadStreamRuntime();
    const firstAgent = new Agent({
      id: 'first-owner-agent',
      name: 'First Owner Agent',
      instructions: 'Test',
      model: createTextStreamModel('first owner response'),
      pubsub,
    });
    const secondAgent = new Agent({
      id: 'second-owner-agent',
      name: 'Second Owner Agent',
      instructions: 'Test',
      model: createTextStreamModel('second owner response'),
      pubsub,
    });

    const firstClaim = await firstRuntime.claimThreadOwnership(
      firstAgent,
      {
        resourceId: 'claimed-user',
        threadId: 'claimed-thread',
      },
      pubsub,
    );
    const secondClaim = await secondRuntime.claimThreadOwnership(
      secondAgent,
      {
        resourceId: 'claimed-user',
        threadId: 'claimed-thread',
      },
      pubsub,
    );

    expect(firstClaim.claimed).toBe(true);
    expect(secondClaim.claimed).toBe(false);

    firstClaim.unsubscribe();
  });

  it('discovers advertised thread peers over pubsub', async () => {
    const pubsub = new EventEmitterPubSub();
    const ownerAgent = new Agent({
      id: 'peer-owner-agent',
      name: 'Peer Owner Agent',
      instructions: 'Test',
      model: createTextStreamModel('owner response'),
      pubsub,
    });
    const discovererAgent = new Agent({
      id: 'peer-discoverer-agent',
      name: 'Peer Discoverer Agent',
      instructions: 'Test',
      model: createTextStreamModel('discoverer response'),
      pubsub,
    });

    const claim = await ownerAgent.claimThreadOwnership({
      resourceId: 'peer-resource',
      threadId: 'peer-thread',
      peer: {
        label: 'Peer Owner',
        title: 'Owner Thread',
        metadata: { mode: 'build' },
      },
    });

    const peers = await discovererAgent.discoverThreadPeers({ timeoutMs: 10 });

    expect(peers).toHaveLength(1);
    expect(peers[0]).toMatchObject({
      id: 'peer-owner-agent:peer-resource:peer-thread',
      agentId: 'peer-owner-agent',
      resourceId: 'peer-resource',
      threadId: 'peer-thread',
      label: 'Peer Owner',
      title: 'Owner Thread',
      metadata: { mode: 'build' },
    });
    expect(peers[0].sourceId).toBeDefined();
    expect(peers[0].discoveredAt).toBeInstanceOf(Date);

    claim.unsubscribe();
  });

  it('marks the discovering agent own advertisements and leaves sibling agents discoverable', async () => {
    const pubsub = new EventEmitterPubSub();
    const sessionAgent = new Agent({
      id: 'session-peer-agent',
      name: 'Session Peer Agent',
      instructions: 'Test',
      model: createTextStreamModel('session response'),
      pubsub,
    });
    const siblingAgent = new Agent({
      id: 'sibling-peer-agent',
      name: 'Sibling Peer Agent',
      instructions: 'Test',
      model: createTextStreamModel('sibling response'),
      pubsub,
    });

    const sessionClaim = await sessionAgent.claimThreadOwnership({
      resourceId: 'shared-peer-resource',
      threadId: 'session-peer-thread',
      peer: { label: 'Session' },
    });
    const siblingClaim = await siblingAgent.claimThreadOwnership({
      resourceId: 'shared-peer-resource',
      threadId: 'sibling-peer-thread',
      peer: { label: 'Sibling' },
    });

    const peers = await sessionAgent.discoverThreadPeers({ timeoutMs: 10 });
    const byId = new Map(peers.map(peer => [peer.id, peer]));

    // Both advertisements live in one process-wide runtime, but only the caller's
    // own thread is the caller's own — a sibling agent is a peer it can address.
    expect(byId.get('session-peer-agent:shared-peer-resource:session-peer-thread')?.selfAdvertised).toBe(true);
    expect(byId.get('sibling-peer-agent:shared-peer-resource:sibling-peer-thread')?.selfAdvertised).toBeUndefined();

    sessionClaim.unsubscribe();
    siblingClaim.unsubscribe();
  });

  it('keeps the own-advertisement mark when another instance answers discovery for the same thread', async () => {
    const pubsub = new RetainedAsyncCallbackPubSub();
    const agent = new Agent({
      id: 'session-peer-agent',
      name: 'Session Peer Agent',
      instructions: 'Test',
      model: createTextStreamModel('session response'),
      pubsub,
    });

    const claim = await agent.claimThreadOwnership({
      resourceId: 'shared-peer-resource',
      threadId: 'session-peer-thread',
      peer: { label: 'Session' },
    });

    // A second live instance with the same thread loaded answers discovery too, and
    // its reply replaces the local entry with one rebuilt from the wire payload — so
    // a mark computed only from the local advertisements is lost on that path.
    const responder: EventCallback = async event => {
      const data = event.data as any;
      if (data?.type !== 'thread-peer-request') return;
      await pubsub.publish(data.replyTopic, {
        type: 'thread-peer-response',
        runId: data.requestId,
        data: {
          type: 'thread-peer-response',
          requestId: data.requestId,
          sourceId: 'other-instance-source',
          peer: {
            id: 'session-peer-agent:shared-peer-resource:session-peer-thread',
            agentId: 'session-peer-agent',
            resourceId: 'shared-peer-resource',
            threadId: 'session-peer-thread',
            label: 'Session',
          },
        },
      });
    };
    await pubsub.subscribe('agent.thread-peer-discovery', responder);

    const peers = await agent.discoverThreadPeers({ timeoutMs: 10 });
    const byId = new Map(peers.map(peer => [peer.id, peer]));

    expect(byId.get('session-peer-agent:shared-peer-resource:session-peer-thread')?.selfAdvertised).toBe(true);

    await pubsub.unsubscribe('agent.thread-peer-discovery', responder);
    claim.unsubscribe();
  });

  it('releases claimed ownership and peer advertisements when reset for tests', async () => {
    const ownerAgent = new Agent({
      id: 'reset-owner-agent',
      name: 'Reset Owner Agent',
      instructions: 'Test',
      model: createTextStreamModel('owner response'),
    });
    const discovererAgent = new Agent({
      id: 'reset-discoverer-agent',
      name: 'Reset Discoverer Agent',
      instructions: 'Test',
      model: createTextStreamModel('discoverer response'),
    });

    const claim = await ownerAgent.claimThreadOwnership({
      resourceId: 'reset-resource',
      threadId: 'reset-thread',
      peer: { label: 'Reset peer' },
    });
    expect(claim.claimed).toBe(true);
    await expect(discovererAgent.discoverThreadPeers({ timeoutMs: 10 })).resolves.toHaveLength(1);

    agentThreadStreamRuntime.resetForTests();

    await expect(discovererAgent.discoverThreadPeers({ timeoutMs: 10 })).resolves.toEqual([]);
  });
});
