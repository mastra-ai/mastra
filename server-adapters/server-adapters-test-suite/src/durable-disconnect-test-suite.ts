import { Agent } from '@mastra/core/agent';
import {
  AGENT_STREAM_TOPIC,
  DurableStepIds,
  createDurableAgent,
  createDurableAgentStream,
  createEventedAgent,
} from '@mastra/core/agent/durable';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import type { ChunkType } from '@mastra/core/stream';
import { createTool } from '@mastra/core/tools';
import { redactStreamChunk, serializeStreamChunk } from '@mastra/server/server-adapter';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

export interface DurableDisconnectTestConfig {
  setupModel: () => Promise<{
    model: ConstructorParameters<typeof Agent>[0]['model'];
    addResponse: (
      sequenceIndex: number,
      response: {
        content?: string;
        toolCalls?: { id: string; name: string; arguments: Record<string, unknown> }[];
      },
    ) => void;
    getRequestCount: () => number;
    close: () => Promise<void>;
  }>;
  observeWithClient?: (baseUrl: string, runId: string, offset?: number) => Promise<ChunkType<unknown>[]>;
  /** Streams through client-js; implement together with observeWithClient. */
  streamWithClient?: (baseUrl: string, body: { messages: string; runId: string }) => Promise<ChunkType<unknown>[]>;
  startServer: (
    mastra: Mastra,
    onDisconnect: (path: string) => void,
  ) => Promise<{
    baseUrl: string;
    close: () => Promise<void>;
  }>;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

async function persistReplayOwner(mastra: Mastra, runId: string, agentId: string) {
  const workflows = await mastra.getStorage()!.getStore('workflows');
  const input = {
    agentId,
    status: 'success' as const,
    output: {},
    payload: {},
    startedAt: Date.now(),
    endedAt: Date.now(),
  };
  await workflows!.persistWorkflowSnapshot({
    workflowName: DurableStepIds.AGENTIC_LOOP,
    runId,
    snapshot: {
      runId,
      status: 'success',
      value: {},
      context: { input },
      activePaths: [],
      activeStepsPath: {},
      serializedStepGraph: [],
      suspendedPaths: {},
      resumeLabels: {},
      waitingPaths: {},
      timestamp: Date.now(),
    },
  });
}

async function collectPublicFrames(response: Response, onFrame?: (frame: ChunkType<unknown>) => void) {
  const frames: ChunkType<unknown>[] = [];
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return frames;
      buffer += value;
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop()!;
      for (const event of events) {
        for (const line of event.split(/\r?\n/)) {
          if (!line.startsWith('data: ')) continue;
          const data = line.slice(6);
          if (data === '[DONE]') continue;
          const frame: ChunkType<unknown> = JSON.parse(data);
          frames.push(frame);
          onFrame?.(frame);
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

// Real TCP disconnects exercise both request-signal propagation and reader cancellation.
export function createDurableDisconnectTestSuite(config: DurableDisconnectTestConfig) {
  describe.each(['plain', 'durable', 'evented'] as const)('HTTP observer disconnect: %s (COR-1489)', kind => {
    let server: Awaited<ReturnType<DurableDisconnectTestConfig['startServer']>> | undefined;
    let fixture: Awaited<ReturnType<DurableDisconnectTestConfig['setupModel']>> | undefined;
    let mastra: Mastra | undefined;
    afterEach(async () => {
      if (mastra) await mastra.shutdown();
      if (server) await server.close();
      if (fixture) await fixture.close();
      server = undefined;
      mastra = undefined;
      fixture = undefined;
    });

    it('forwards history and ordered run outcomes without closing the thread subscription (COR-1500)', async () => {
      fixture = await config.setupModel();
      fixture.addResponse(0, { content: 'first answer' });
      fixture.addResponse(1, { content: 'second answer' });
      const inner = new Agent({
        id: 'subscription-agent',
        name: 'Subscription agent',
        instructions: 'Answer briefly.',
        model: fixture.model,
        memory: new MockMemory({ storage: new InMemoryStore() }),
      });
      const agent =
        kind === 'durable'
          ? createDurableAgent({ agent: inner })
          : kind === 'evented'
            ? createEventedAgent({ agent: inner })
            : inner;
      mastra = new Mastra({ agents: { agent }, storage: new InMemoryStore() });
      server = await config.startServer(mastra, () => {});
      const controller = new AbortController();
      const coordinates = { resourceId: 'subscription-user', threadId: `subscription-${kind}` };
      const response = await fetch(`${server.baseUrl}/api/agents/agent/threads/subscribe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...coordinates, withInitialHistory: true, withRunStatus: true }),
        signal: controller.signal,
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffered = '';
      async function nextChunk(): Promise<{ type: string; runId: string; payload: Record<string, unknown> }> {
        for (;;) {
          const boundary = buffered.indexOf('\n\n');
          if (boundary !== -1) {
            const frame = buffered.slice(0, boundary);
            buffered = buffered.slice(boundary + 2);
            const data = frame.split('\n').find(line => line.startsWith('data: '));
            if (data) return JSON.parse(data.slice(6));
          } else {
            const next = await reader.read();
            expect(next.done).toBe(false);
            buffered += decoder.decode(next.value, { stream: true });
          }
        }
      }
      try {
        expect(await nextChunk()).toMatchObject({ type: 'thread-history', payload: { activeRunId: null } });
        for (const answer of ['first answer', 'second answer']) {
          const reading = (async () => {
            let text = '';
            for (;;) {
              const chunk = await nextChunk();
              if (chunk.type === 'text-delta') text += chunk.payload.text;
              if (chunk.type === 'thread-run-status') return { text, runId: chunk.runId, status: chunk.payload.status };
            }
          })();
          const output = await agent.stream('Hello', {
            memory: { thread: coordinates.threadId, resource: coordinates.resourceId },
          });
          for await (const _chunk of output.fullStream) {
            /* Drain the producer as well as its HTTP observer. */
          }
          expect(await reading).toEqual({ text: answer, runId: output.runId, status: 'success' });
        }
      } finally {
        controller.abort();
        await reader.cancel().catch(() => {});
      }
    }, 30_000);

    if (kind !== 'plain') {
      it.each(['error', 'abort', 'abort-without-text', 'aborted-finish'] as const)(
        'replays %s as public terminal frames (COR-1498)',
        async terminal => {
          fixture = await config.setupModel();
          const agent = (kind === 'durable' ? createDurableAgent : createEventedAgent)({
            agent: new Agent({
              id: 'terminal-agent',
              name: 'Terminal agent',
              instructions: 'Unused',
              model: fixture.model,
            }),
            cleanupTimeoutMs: 60_000,
          });
          mastra = new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false });
          server = await config.startServer(mastra, () => {});
          const runId = `observe-terminal-${kind}-${terminal}`;
          const topic = AGENT_STREAM_TOPIC(runId);
          // Exercise the real replay log and core adapter as the reference, including
          // lifecycle records that consume offsets but must not leak onto the wire.
          await agent.pubsub.publish(topic, { runId, type: 'iteration-complete', data: {} });
          await agent.pubsub.publish(topic, { runId, type: 'suspended', data: { type: 'suspension' } });
          await agent.pubsub.publish(topic, {
            runId,
            type: terminal === 'aborted-finish' ? 'finish' : terminal === 'abort-without-text' ? 'abort' : terminal,
            data:
              terminal === 'error'
                ? {
                    error: {
                      id: 'TEST_ERROR',
                      name: 'ProviderError',
                      message: 'Provider unavailable',
                      stack: 'producer-stack',
                    },
                  }
                : terminal === 'abort' || terminal === 'abort-without-text'
                  ? { ...(terminal === 'abort' ? { text: 'partial answer' } : {}), steps: [] }
                  : {
                      output: {
                        text: 'partial answer',
                        steps: [],
                        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
                      },
                      stepResult: { reason: 'abort' },
                    },
          });
          const reference = createDurableAgentStream({
            pubsub: agent.pubsub,
            runId,
            messageId: 'reference',
            model: { version: 'v3', modelId: undefined, provider: undefined },
          });
          const expected: unknown[] = [];
          try {
            for await (const chunk of reference.output.fullStream) {
              // The server redacts every chunk it sends (`streamOptions.redact` defaults to on).
              const serialized = serializeStreamChunk(redactStreamChunk(chunk));
              if (!serialized.ok) throw serialized.error;
              expected.push(JSON.parse(serialized.json));
            }
          } finally {
            await reference.cleanup();
          }
          const observe = () =>
            fetch(`${server!.baseUrl}/api/agents/agent/observe`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ runId }),
            });
          // A replay topic alone is not proof that this agent owns the run.
          expect((await observe()).status).toBe(404);
          await persistReplayOwner(mastra, runId, 'another-agent');
          expect((await observe()).status).toBe(403);
          await persistReplayOwner(mastra, runId, agent.id);
          // Log indices are opaque cursors, not positions: a fresh log is
          // seeded from the clock, so read the three entries' real indices
          // instead of assuming 0/1/2.
          const logIndices = (await agent.pubsub.getHistory(topic, 0)).map(event => event.index as number);
          expect(logIndices).toHaveLength(3);
          const terminalIndex = logIndices.at(-1)!;
          // Resuming at any of the run's own indices still yields every public
          // frame: the two entries before the terminal one are lifecycle
          // records that never reach the wire.
          for (const offset of logIndices) {
            const response = await fetch(`${server.baseUrl}/api/agents/agent/observe`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ runId, offset }),
            });
            expect(response.status).toBe(200);
            expect(await collectPublicFrames(response)).toEqual(expected);
          }
          expect(expected).toHaveLength(terminal === 'error' ? 1 : 2);
          // Only the terminal entry's finish frame carries its log index: the
          // abort frame synthesized before it has none, so the last indexed
          // frame is always the finish, and resuming past the entry returns
          // nothing and closes.
          expect(expected.map(frame => (frame as { index?: number }).index)).toEqual(
            terminal === 'error' ? [terminalIndex] : [undefined, terminalIndex],
          );
          const pastEnd = await fetch(`${server.baseUrl}/api/agents/agent/observe`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ runId, offset: terminalIndex + 1 }),
          });
          expect(await collectPublicFrames(pastEnd)).toEqual([]);
          if (config.observeWithClient) expect(await config.observeWithClient(server.baseUrl, runId)).toEqual(expected);
        },
      );

      it('preserves finish metadata after a model error chunk (COR-1498)', async () => {
        fixture = await config.setupModel();
        const agent = (kind === 'durable' ? createDurableAgent : createEventedAgent)({
          agent: new Agent({ id: 'error-agent', name: 'Error agent', instructions: 'Unused', model: fixture.model }),
        });
        mastra = new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false });
        server = await config.startServer(mastra, () => {});
        const runId = `observe-model-error-${kind}`;
        await persistReplayOwner(mastra, runId, agent.id);
        const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 };
        const output = { text: '', steps: [], usage };
        const stepResult = { reason: 'error', warnings: [], isContinued: false };
        await agent.pubsub.publish(AGENT_STREAM_TOPIC(runId), {
          runId,
          type: 'chunk',
          data: { type: 'error', runId, from: 'AGENT', payload: { error: { message: 'Provider unavailable' } } },
        });
        await agent.pubsub.publish(AGENT_STREAM_TOPIC(runId), {
          runId,
          type: 'chunk',
          data: { type: 'step-finish', runId, from: 'AGENT', payload: { output, stepResult, metadata: {} } },
        });
        await agent.pubsub.publish(AGENT_STREAM_TOPIC(runId), { runId, type: 'finish', data: { output, stepResult } });
        const reference = createDurableAgentStream({
          pubsub: agent.pubsub,
          runId,
          messageId: 'reference',
          model: { version: 'v3', modelId: undefined, provider: undefined },
        });
        const expected: unknown[] = [];
        try {
          for await (const chunk of reference.output.fullStream) {
            // The server redacts every chunk it sends (`streamOptions.redact` defaults to on).
            const serialized = serializeStreamChunk(redactStreamChunk(chunk));
            if (!serialized.ok) throw serialized.error;
            expected.push(JSON.parse(serialized.json));
          }
        } finally {
          await reference.cleanup();
        }
        const response = await fetch(`${server.baseUrl}/api/agents/agent/observe`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ runId }),
        });
        const frames = await collectPublicFrames(response);
        expect(frames.map(frame => frame.type)).toEqual(['error', 'step-finish', 'finish']);
        expect(frames).toEqual(expected);
        expect(frames.at(-1)).toMatchObject({ payload: { output: { usage }, stepResult: { reason: 'error' } } });
        if (config.observeWithClient) expect(await config.observeWithClient(server.baseUrl, runId)).toEqual(expected);
      });

      it.each([false, true])(
        'matches public finish usage when terminal raw is present: %s (COR-1498)',
        async explicit => {
          fixture = await config.setupModel();
          const agent = (kind === 'durable' ? createDurableAgent : createEventedAgent)({
            agent: new Agent({ id: 'usage-agent', name: 'Usage agent', instructions: 'Unused', model: fixture.model }),
          });
          mastra = new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false });
          server = await config.startServer(mastra, () => {});
          const runId = `observe-usage-${kind}-${explicit}`;
          await persistReplayOwner(mastra, runId, agent.id);
          const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 };
          const raw = { source: 'first step' };
          const steps = [{ usage: { ...usage, raw } }, { usage }];
          for (const step of steps) {
            await agent.pubsub.publish(AGENT_STREAM_TOPIC(runId), {
              runId,
              type: 'chunk',
              data: {
                type: 'step-finish',
                runId,
                from: 'AGENT',
                payload: {
                  output: step,
                  stepResult: { reason: 'stop', warnings: [], isContinued: false },
                  metadata: {},
                },
              },
            });
          }
          await agent.pubsub.publish(AGENT_STREAM_TOPIC(runId), {
            runId,
            type: 'finish',
            data: {
              output: { text: '', steps, usage: { ...usage, ...(explicit ? { raw: { source: 'finish' } } : {}) } },
              stepResult: { reason: 'stop' },
            },
          });
          const reference = createDurableAgentStream({
            pubsub: agent.pubsub,
            runId,
            messageId: 'reference',
            model: { version: 'v3', modelId: undefined, provider: undefined },
          });
          let expected: unknown;
          try {
            for await (const chunk of reference.output.fullStream) {
              if (chunk.type === 'finish') {
                const serialized = serializeStreamChunk(chunk);
                if (!serialized.ok) throw serialized.error;
                expected = JSON.parse(serialized.json).payload.output.usage;
              }
            }
          } finally {
            await reference.cleanup();
          }
          expect(expected).toEqual({ ...usage, raw });
          const response = await fetch(`${server.baseUrl}/api/agents/agent/observe`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ runId }),
          });
          const frames = await collectPublicFrames(response);
          const finish = frames.find(frame => frame.type === 'finish');
          expect(finish?.payload.output.usage).toEqual(expected);
        },
      );

      it('drains replay before a rejecting error without emitting DONE (COR-1498)', async () => {
        fixture = await config.setupModel();
        const agent = (kind === 'durable' ? createDurableAgent : createEventedAgent)({
          agent: new Agent({ id: 'reject-agent', name: 'Reject agent', instructions: 'Unused', model: fixture.model }),
        });
        mastra = new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false });
        server = await config.startServer(mastra, () => {});
        const runId = `observe-reject-${kind}`;
        await persistReplayOwner(mastra, runId, agent.id);
        const prefix = { type: 'text-delta', runId, from: 'AGENT', payload: { text: 'before rejection' } };
        await agent.pubsub.publish(AGENT_STREAM_TOPIC(runId), { runId, type: 'chunk', data: prefix });
        await agent.pubsub.publish(AGENT_STREAM_TOPIC(runId), {
          runId,
          type: 'error',
          data: { delivery: 'reject', error: { name: 'Error', message: 'Run superseded' } },
        });
        const response = await fetch(`${server.baseUrl}/api/agents/agent/observe`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ runId }),
        });
        expect(response.status).toBe(200);
        const wire = await response.text();
        // The chunk carries its own log index, an opaque clock-seeded cursor
        // rather than a position, so read it back from the log.
        const [chunkEntry] = await agent.pubsub.getHistory(AGENT_STREAM_TOPIC(runId), 0);
        expect(wire).toContain(JSON.stringify({ ...prefix, index: chunkEntry!.index }));
        expect(wire).not.toContain('[DONE]');
        expect(wire).not.toContain('"type":"error"');
      });

      it('reattaches with the same public frames as stream, including tools and finish metadata (COR-1498)', async () => {
        fixture = await config.setupModel();
        const entered = deferred();
        const gate = deferred();
        const liveFrames: ChunkType<unknown>[] = [];
        const tool = createTool({
          id: 'lookup',
          description: 'Look up an answer',
          inputSchema: z.object({}),
          execute: async () => {
            entered.resolve();
            await gate.promise;
            return { answer: 42 };
          },
        });
        let processedChunks = 0;
        const inner = new Agent({
          id: 'observe-agent',
          name: 'Observe agent',
          instructions: 'Look up the answer.',
          model: fixture.model,
          tools: { lookup: tool },
          outputProcessors: [
            {
              id: 'count-output-chunks',
              async processOutputStream({ part }) {
                processedChunks++;
                return part;
              },
            },
          ],
        });
        const agent = (kind === 'durable' ? createDurableAgent : createEventedAgent)({
          agent: inner,
          cleanupTimeoutMs: 60_000,
        });
        mastra = new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false });
        server = await config.startServer(mastra, () => {});
        fixture.addResponse(0, {
          content: 'Looking up',
          toolCalls: [{ id: 'lookup-1', name: 'lookup', arguments: {} }],
        });
        fixture.addResponse(1, { content: 'The answer is 42.' });
        const runId = `observe-parity-${kind}`;
        const base = `${server.baseUrl}/api/agents/agent`;
        const post = async (route: string, body: object) => {
          const response = await fetch(`${base}/${route}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          expect(response.status).toBe(200);
          return response;
        };
        const original = collectPublicFrames(await post('stream', { messages: 'Find the answer', runId, maxSteps: 3 }));
        try {
          await entered.promise;
          const live = collectPublicFrames(await post('observe', { runId, offset: 0 }), frame => {
            liveFrames.push(frame);
          });
          await expect.poll(() => liveFrames.some(frame => frame.type === 'tool-call'), { timeout: 2000 }).toBe(true);
          // Detaching another observer must not cancel the gated tool or erase replay history.
          const detached = await post('observe', { runId });
          await detached.body!.cancel();
          gate.resolve();
          const frames = await original;
          expect(await live).toEqual(frames);
          expect(
            frames
              .filter(frame => frame.type === 'text-delta')
              .map(frame => frame.payload.text)
              .join(''),
          ).toBe('Looking upThe answer is 42.');
          expect(frames.some(frame => frame.type === 'tool-result')).toBe(true);
          expect(frames.filter(frame => frame.type === 'step-start')).toHaveLength(2);
          expect(frames.at(-1)).toMatchObject({ type: 'finish', runId, payload: { stepResult: { reason: 'stop' } } });
          const processedAtFinish = processedChunks;
          expect(processedAtFinish).toBeGreaterThan(0);
          for (const offset of [undefined, 0]) {
            expect(await collectPublicFrames(await post('observe', { runId, offset }))).toEqual(frames);
            if (config.observeWithClient) {
              expect(await config.observeWithClient(server.baseUrl, runId, offset)).toEqual(frames);
            }
          }
          const history = await agent.pubsub.getHistory(AGENT_STREAM_TOPIC(runId));
          const delta = history.find(event => event.type === 'chunk' && event.data?.type === 'text-delta');
          expect(delta).toBeDefined();
          const firstDelta = frames.findIndex(frame => frame.type === 'text-delta');
          expect(await collectPublicFrames(await post('observe', { runId, offset: delta!.index }))).toEqual(
            frames.slice(firstDelta),
          );
          expect(await collectPublicFrames(await post('observe', { runId, offset: delta!.index! + 1 }))).toEqual(
            frames.slice(firstDelta + 1),
          );
          if (config.observeWithClient) {
            expect(await config.observeWithClient(server.baseUrl, runId, delta!.index)).toEqual(
              frames.slice(firstDelta),
            );
          }
          expect(processedChunks).toBe(processedAtFinish);
        } finally {
          gate.resolve();
          await original;
        }
      });

      it('resumes a multi-step tool loop after the last frame index received from /stream (COR-1506)', async () => {
        fixture = await config.setupModel();
        const tool = createTool({
          id: 'lookup',
          description: 'Look up a value',
          inputSchema: z.object({ n: z.number() }),
          execute: async ({ n }) => ({ value: n * 10 }),
        });
        const agent = (kind === 'durable' ? createDurableAgent : createEventedAgent)({
          agent: new Agent({
            id: 'resume-agent',
            name: 'Resume agent',
            instructions: 'Look up values.',
            model: fixture.model,
            tools: { lookup: tool },
          }),
          cleanupTimeoutMs: 60_000,
        });
        mastra = new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false });
        server = await config.startServer(mastra, () => {});
        fixture.addResponse(0, {
          content: 'First',
          toolCalls: [{ id: 'call-1', name: 'lookup', arguments: { n: 1 } }],
        });
        fixture.addResponse(1, {
          content: 'Second',
          toolCalls: [{ id: 'call-2', name: 'lookup', arguments: { n: 2 } }],
        });
        fixture.addResponse(2, { content: 'Done: 10 and 20.' });
        // For the client-js stream below; aimock only sequences fixtures registered before the first request.
        fixture.addResponse(3, { content: 'Again: 30.' });
        const runId = `observe-resume-${kind}`;
        const post = async (route: string, body: object) => {
          const response = await fetch(`${server!.baseUrl}/api/agents/agent/${route}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          expect(response.status).toBe(200);
          return response;
        };
        const frames = await collectPublicFrames(
          await post('stream', { messages: 'Look up 1 then 2', runId, maxSteps: 5 }),
        );
        expect(frames.filter(frame => frame.type === 'step-start')).toHaveLength(3);
        expect(frames.at(-1)).toMatchObject({ type: 'finish' });
        // Every frame carries its run-log index, and the tool loop's lifecycle records leave gaps.
        expect(frames.every(frame => typeof frame.index === 'number')).toBe(true);
        expect(frames.at(-1)!.index).toBeGreaterThan(frames.length - 1);

        // Replay from 0 is the first connection again, frame for frame.
        expect(await collectPublicFrames(await post('observe', { runId, offset: 0 }))).toEqual(frames);

        // A client that lost its connection after `cut` frames resumes after the last index it saw.
        const resumeAt = (cut: number) => (cut === 0 ? 0 : frames[cut - 1]!.index! + 1);
        const mismatches: string[] = [];
        for (let cut = 0; cut <= frames.length; cut++) {
          const resumed = await collectPublicFrames(await post('observe', { runId, offset: resumeAt(cut) }));
          const combined = [...frames.slice(0, cut), ...resumed];
          if (JSON.stringify(combined) !== JSON.stringify(frames)) {
            mismatches.push(`cut ${cut}/${frames.length}: ${combined.length - frames.length} extra`);
          }
        }
        expect(mismatches).toEqual([]);

        const cuts = [0, Math.floor(frames.length / 2), frames.length - 1, frames.length];
        if (config.observeWithClient) {
          for (const cut of cuts) {
            expect([
              ...frames.slice(0, cut),
              ...(await config.observeWithClient(server.baseUrl, runId, resumeAt(cut))),
            ]).toEqual(frames);
          }
        }
        if (config.streamWithClient) {
          const clientRunId = `${runId}-client`;
          const clientFrames = await config.streamWithClient(server.baseUrl, {
            messages: 'Say it again',
            runId: clientRunId,
          });
          expect(clientFrames.at(-1)).toMatchObject({ type: 'finish' });
          expect(clientFrames.some(frame => frame.type === 'error')).toBe(false);
          expect(clientFrames.every(frame => typeof frame.index === 'number')).toBe(true);
          const mid = Math.floor(clientFrames.length / 2);
          expect([
            ...clientFrames.slice(0, mid),
            ...(await config.observeWithClient!(server.baseUrl, clientRunId, clientFrames[mid - 1]!.index! + 1)),
          ]).toEqual(clientFrames);
        }
      });

      it('keeps numbering and resuming by index across a tool-approval suspend (COR-1506)', async () => {
        fixture = await config.setupModel();
        const storage = new InMemoryStore();
        const authorize = createTool({
          id: 'authorize',
          description: 'Authorize the lookup',
          inputSchema: z.object({}),
          requireApproval: true,
          execute: async () => ({ approved: true }),
        });
        const lookup = createTool({
          id: 'lookup',
          description: 'Look up a value',
          inputSchema: z.object({ n: z.number() }),
          execute: async ({ n }) => ({ value: n * 10 }),
        });
        const agent = (kind === 'durable' ? createDurableAgent : createEventedAgent)({
          agent: new Agent({
            id: 'suspend-agent',
            name: 'Suspend agent',
            instructions: 'Authorize, then look up.',
            model: fixture.model,
            memory: new MockMemory({ storage }),
            tools: { authorize, lookup },
          }),
          cleanupTimeoutMs: 60_000,
        });
        mastra = new Mastra({ agents: { agent }, storage, logger: false });
        server = await config.startServer(mastra, () => {});
        fixture.addResponse(0, {
          content: 'Asking',
          toolCalls: [{ id: 'authorize-1', name: 'authorize', arguments: {} }],
        });
        fixture.addResponse(1, {
          content: 'Looking',
          toolCalls: [{ id: 'call-1', name: 'lookup', arguments: { n: 1 } }],
        });
        fixture.addResponse(2, { content: 'Done: 10.' });
        const runId = `observe-suspend-${kind}`;
        const memory = { thread: runId, resource: 'suspend-user' };
        const post = async (route: string, body: object) => {
          const response = await fetch(`${server!.baseUrl}/api/agents/agent/${route}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          expect(response.status).toBe(200);
          return response;
        };

        // Before the suspend: /stream stays open, so read up to the approval request and drop it.
        const suspended: ChunkType<unknown>[] = [];
        const dropped = new AbortController();
        const streaming = await fetch(`${server.baseUrl}/api/agents/agent/stream`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: dropped.signal,
          body: JSON.stringify({ messages: 'Authorize then look up 1', runId, memory, maxSteps: 5 }),
        });
        expect(streaming.status).toBe(200);
        await collectPublicFrames(streaming, frame => {
          suspended.push(frame);
          if (frame.type === 'tool-call-approval') dropped.abort();
        }).catch(error => {
          if (error.name !== 'AbortError') throw error;
        });
        expect(suspended.at(-1)).toMatchObject({ type: 'tool-call-approval' });
        expect(suspended.every(frame => typeof frame.index === 'number')).toBe(true);

        // While the run is parked, a client that saw everything up to the approval request, and
        // one that dropped earlier, each resume after their last index and stay attached.
        const mid = Math.floor(suspended.length / 2);
        const parkedObservers = [suspended.length, mid].map(async cut => ({
          cut,
          frames: await collectPublicFrames(await post('observe', { runId, offset: suspended[cut - 1]!.index! + 1 })),
        }));
        // Let both subscriptions settle on the parked run before approving.
        await new Promise(resolve => setTimeout(resolve, 200));

        const approved = await collectPublicFrames(
          await post('approve-tool-call', { runId, toolCallId: 'authorize-1', memory, maxSteps: 5 }),
        );
        expect(approved.at(-1)).toMatchObject({ type: 'finish' });
        // The resumed execution keeps numbering the same run log past the suspend.
        expect(approved.every(frame => typeof frame.index === 'number')).toBe(true);
        expect(approved[0]!.index!).toBeGreaterThan(suspended.at(-1)!.index!);
        const frames = [...suspended, ...approved];
        expect(frames.map(frame => frame.index)).toEqual([...frames.map(frame => frame.index!)].sort((a, b) => a - b));

        for (const { cut, frames: resumed } of await Promise.all(parkedObservers)) {
          expect([...suspended.slice(0, cut), ...resumed]).toEqual(frames);
        }

        // Replay from 0 is both connections joined, and every cut across the suspend resumes cleanly.
        expect(await collectPublicFrames(await post('observe', { runId, offset: 0 }))).toEqual(frames);
        const mismatches: string[] = [];
        for (let cut = 0; cut <= frames.length; cut++) {
          const offset = cut === 0 ? 0 : frames[cut - 1]!.index! + 1;
          const combined = [
            ...frames.slice(0, cut),
            ...(await collectPublicFrames(await post('observe', { runId, offset }))),
          ];
          if (JSON.stringify(combined) !== JSON.stringify(frames)) {
            mismatches.push(`cut ${cut}/${frames.length}: ${combined.length - frames.length} extra`);
          }
        }
        expect(mismatches).toEqual([]);
      }, 30_000);
    }

    if (kind === 'plain') {
      // Plain-agent /stream doesn't carry `index` yet (COR-1510): the caller gets each chunk
      // before the cache numbers it. /observe reads the numbered log, so its frames do.
      it('numbers every /observe frame with the index its log entry holds (COR-1506)', async () => {
        fixture = await config.setupModel();
        const tool = createTool({
          id: 'lookup',
          description: 'Look up a value',
          inputSchema: z.object({ n: z.number() }),
          execute: async ({ n }) => ({ value: n * 10 }),
        });
        const agent = new Agent({
          id: 'plain-resume-agent',
          name: 'Plain resume agent',
          instructions: 'Look up values.',
          model: fixture.model,
          tools: { lookup: tool },
        });
        mastra = new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false });
        server = await config.startServer(mastra, () => {});
        fixture.addResponse(0, {
          content: 'First',
          toolCalls: [{ id: 'call-1', name: 'lookup', arguments: { n: 1 } }],
        });
        fixture.addResponse(1, {
          content: 'Second',
          toolCalls: [{ id: 'call-2', name: 'lookup', arguments: { n: 2 } }],
        });
        fixture.addResponse(2, { content: 'Done: 10 and 20.' });
        const runId = 'observe-resume-plain';
        const post = async (route: string, body: object) => {
          const response = await fetch(`${server!.baseUrl}/api/agents/agent/${route}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          expect(response.status).toBe(200);
          return response;
        };
        const streamed = await collectPublicFrames(
          await post('stream', { messages: 'Look up 1 then 2', runId, maxSteps: 5 }),
        );
        expect(streamed.filter(frame => frame.type === 'step-start')).toHaveLength(3);

        const pubsub = agent.__getStreamBus()!.pubsub;
        const topic = AGENT_STREAM_TOPIC(runId);
        await expect
          .poll(async () => (await pubsub.getHistory(topic)).some(event => event.type === 'finish'), { timeout: 5000 })
          .toBe(true);
        const history = await pubsub.getHistory(topic);
        const frames = await collectPublicFrames(await post('observe', { runId }));
        // Same sequence of chunks as /stream, now numbered. Plain agents' replayed step-finish and
        // finish payloads already differ from the live ones (separate from numbering, see COR-1510),
        // so only frame types are compared against /stream.
        expect(frames.map(frame => frame.type)).toEqual(streamed.map(frame => frame.type));
        expect(frames.every(frame => typeof frame.index === 'number')).toBe(true);
        for (const frame of frames) {
          const entry = history.find(event => event.index === frame.index);
          expect(entry, `log entry ${frame.index}`).toBeDefined();
          if (entry!.type === 'chunk') expect(entry!.data.type).toBe(frame.type);
          else expect(entry!.type).toBe(frame.type);
        }
        expect(frames.every((frame, i) => i === 0 || frame.index! > frames[i - 1]!.index!)).toBe(true);

        const resumeAt = (cut: number) => (cut === 0 ? 0 : frames[cut - 1]!.index! + 1);
        const mismatches: string[] = [];
        for (let cut = 0; cut <= frames.length; cut++) {
          const resumed = await collectPublicFrames(await post('observe', { runId, offset: resumeAt(cut) }));
          if (JSON.stringify([...frames.slice(0, cut), ...resumed]) !== JSON.stringify(frames)) {
            mismatches.push(`cut ${cut}/${frames.length}`);
          }
        }
        expect(mismatches).toEqual([]);
        if (config.observeWithClient) {
          const mid = Math.floor(frames.length / 2);
          expect([
            ...frames.slice(0, mid),
            ...(await config.observeWithClient(server.baseUrl, runId, resumeAt(mid))),
          ]).toEqual(frames);
        }
      }, 30_000);
    }

    for (const route of [
      'stream',
      'stream-alias',
      'stream-until-idle',
      'resume-stream',
      'resume-alias',
      'resume-stream-until-idle',
      'approve-tool-call',
      'decline-tool-call',
    ] as const) {
      for (const { durable, explicitAbort } of (kind === 'plain' ? ([undefined, false] as const) : [undefined]).flatMap(
        durable => [false, true, 'run', 'threadless'].map(explicitAbort => ({ durable, explicitAbort })),
      )) {
        if (typeof explicitAbort === 'string' && (kind === 'plain' || !['stream', 'stream-alias'].includes(route)))
          continue;
        const threadless = explicitAbort === 'threadless';
        it(`${route}${durable === false ? ' (durable:false)' : ''}: disconnect ${explicitAbort ? `then explicit ${explicitAbort === true ? 'thread' : explicitAbort} abort stops execution` : 'preserves durable execution and replay'}`, async () => {
          fixture = await config.setupModel();
          const entered = deferred();
          const gate = deferred();
          const disconnected = deferred();
          const calls: number[] = [];
          let toolSignal: AbortSignal | undefined;
          const storage = new InMemoryStore();
          const memory = new MockMemory({ storage });
          const slow = createTool({
            id: 'slow',
            description: 'Execute a numbered step',
            inputSchema: z.object({ n: z.number() }),
            execute: async ({ n }, context) => {
              calls.push(n);
              if (n === 1) {
                toolSignal = context?.abortSignal;
                entered.resolve();
                await Promise.race([
                  gate.promise,
                  new Promise<void>(resolve => {
                    if (toolSignal?.aborted) return resolve();
                    toolSignal?.addEventListener('abort', () => resolve(), { once: true });
                  }),
                ]);
              }
              return { n };
            },
          });
          const research = createTool({
            id: 'research',
            description: 'Background research',
            inputSchema: z.object({}),
            background: { enabled: true },
            execute: async () => ({ done: true }),
          });
          let authorizations = 0;
          const authorize = createTool({
            id: 'authorize',
            description: 'Authorize the steps',
            inputSchema: z.object({}),
            requireApproval: true,
            execute: async () => {
              authorizations++;
              return { approved: true };
            },
          });
          const resumed = route.startsWith('resume') || route.endsWith('tool-call');
          const offset = resumed ? 1 : 0;
          const inner = new Agent({
            id: 'disconnect-agent',
            name: 'Disconnect agent',
            durable,
            instructions: 'Execute three steps.',
            model: fixture.model,
            ...(threadless ? {} : { memory }),
            tools: { slow, research, authorize },
            backgroundTasks: { tools: { research: true } },
          });
          const agent =
            kind === 'durable'
              ? createDurableAgent({ agent: inner })
              : kind === 'evented'
                ? createEventedAgent({ agent: inner })
                : inner;
          const otherAgent = createDurableAgent({
            agent: new Agent({
              id: 'other-agent',
              name: 'Other agent',
              instructions: 'Do not run.',
              model: fixture.model,
            }),
          });
          mastra = new Mastra({
            agents: { agent, otherAgent },
            storage,
            logger: false,
            backgroundTasks: { enabled: true, globalConcurrency: 5, perAgentConcurrency: 3 },
          });
          server = await config.startServer(mastra, path => {
            if (!resumed || !path.endsWith('/stream')) disconnected.resolve();
          });
          const base = `${server.baseUrl}/api/agents/agent`;
          if (resumed)
            fixture.addResponse(0, {
              toolCalls: [{ id: 'authorize-1', name: 'authorize', arguments: {} }],
            });
          for (let n = 1; n <= 3; n++)
            fixture.addResponse(offset + n - 1, {
              toolCalls: [{ id: `slow-${n}`, name: 'slow', arguments: { n } }],
            });
          fixture.addResponse(offset + 3, { content: 'done: 3 results' });
          const runId = `disconnect-${kind}-${route}-${explicitAbort}`;
          const thread = { thread: runId, resource: 'disconnect-user' };
          if (resumed) {
            const parked = await fetch(`${base}/stream`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ messages: 'Start', runId, memory: thread, maxSteps: 6 }),
            });
            expect(parked.status).toBe(200);
            const reader = parked.body!.getReader();
            let received = '';
            while (!received.includes('tool-call-approval')) {
              const { done, value } = await reader.read();
              expect(done).toBe(false);
              received += new TextDecoder().decode(value);
            }
            await reader.cancel();
          }
          const client = new AbortController();
          const endpoint = route === 'stream-alias' ? 'stream' : route === 'resume-alias' ? 'resume-stream' : route;
          const request = fetch(`${base}/${endpoint}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            signal: client.signal,
            body: JSON.stringify({
              ...(resumed ? { resumeData: { approved: true }, toolCallId: 'authorize-1' } : { messages: 'Start' }),
              runId,
              ...(threadless ? {} : { memory: thread }),
              maxSteps: 6,
              ...(['stream-alias', 'resume-alias'].includes(route) ? { untilIdle: true } : {}),
            }),
          })
            .then(async response => {
              expect(response.status).toBe(200);
              await response.text();
            })
            .catch(error => {
              if (error.name !== 'AbortError') throw error;
            });
          try {
            await entered.promise;
            client.abort();
            await disconnected.promise;
            await request;
            if (durable !== false && explicitAbort) {
              const runScoped = typeof explicitAbort === 'string';
              if (runScoped) {
                const denied = await fetch(`${server.baseUrl}/api/agents/otherAgent/runs/${runId}/abort`, {
                  method: 'POST',
                });
                expect(denied.status).toBe(403);
                expect(toolSignal?.aborted).toBe(false);
              }
              const response = await fetch(`${base}/${runScoped ? `runs/${runId}/abort` : 'threads/abort'}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                ...(runScoped
                  ? {}
                  : { body: JSON.stringify({ threadId: runId, resourceId: thread.resource, expectedRunId: runId }) }),
              });
              const result = await response.json();
              expect(response.status).toBe(200);
              expect(result).toEqual({ aborted: true });
            }
            const completes = durable !== false && !explicitAbort;
            if (!completes) await vi.waitFor(() => expect(toolSignal?.aborted).toBe(true));
            else expect(toolSignal?.aborted).toBe(false);
            const observing =
              durable === false
                ? undefined
                : fetch(`${base}/observe`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ runId }),
                  });
            gate.resolve();
            if (observing) {
              const response = await observing;
              expect(response.status).toBe(200);
              const replay = await response.text();
              expect(replay).toContain('finish');
              if (completes) expect(replay).toContain('done: 3 results');
              else expect(replay).toContain('abort');
            }
            await vi.waitFor(() => expect(calls).toEqual(completes ? [1, 2, 3] : [1]));
            expect(fixture.getRequestCount()).toBe(offset + (completes ? 4 : 1));
            if (resumed) expect(authorizations).toBe(route === 'decline-tool-call' ? 0 : 1);
            if (kind !== 'plain') {
              const workflows = (await storage.getStore('workflows'))!;
              await vi.waitFor(async () => {
                for (const workflowName of ['durable-agentic-loop', 'durable-agentic-execution']) {
                  expect(await workflows.loadWorkflowSnapshot({ workflowName, runId })).toBeFalsy();
                }
              });
            }
            if (completes) {
              await vi.waitFor(async () => {
                const { messages } = await memory.recall({ threadId: runId, resourceId: thread.resource });
                expect(
                  messages
                    .flatMap(m => m.content.parts ?? [])
                    .some(p => p.type === 'text' && p.text === 'done: 3 results'),
                ).toBe(true);
              });
              const replay = await fetch(`${base}/observe`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ runId }),
              }).then(response => response.text());
              expect(replay).toContain('done: 3 results');
              expect(replay).toContain('finish');
              const lateAbort = await fetch(`${base}/runs/${runId}/abort`, { method: 'POST' });
              expect(lateAbort.status).toBe(200);
              // The run already finished, so the server reports it as terminal
              // rather than making the caller retry a cancellation that cannot happen.
              expect(await lateAbort.json()).toEqual({ aborted: false, reason: 'finished' });
              expect(fixture.getRequestCount()).toBe(offset + 4);
            }
          } finally {
            gate.resolve();
            client.abort();
          }
        }, 30_000);
      }
    }
  });
}
