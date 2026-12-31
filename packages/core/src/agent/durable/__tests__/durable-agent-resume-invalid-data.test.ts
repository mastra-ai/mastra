/**
 * Regression test for #28229: a durable resume with data that fails the resumeSchema of the
 * tool the run will execute must reject before it touches the run, so a corrected retry still
 * resumes it. Valid data must keep resuming whatever the agent's current tool catalog says.
 */
import type { LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { FGADeniedError } from '../../../auth/ee/fga-check';
import type { IFGAProvider } from '../../../auth/ee/interfaces/fga';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import type { ChunkType } from '../../../stream/types';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import type { AgentConfig } from '../../types';
import { DurableStepIds } from '../constants';
import { createDurableAgent } from '../create-durable-agent';
import { createEventedAgent } from '../create-evented-agent';
import { globalRunRegistry } from '../run-registry';

type Engine = 'durable' | 'evented';
type AgentOverrides = Pick<AgentConfig, 'tools' | 'inputProcessors' | 'hooks'>;

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const pubsubs: EventEmitterPubSub[] = [];
const fga: IFGAProvider = {
  check: async () => true,
  require: async (user, input) => {
    if (user.id === 'denied') throw new FGADeniedError(user, input.resource, input.permission);
  },
  filterAccessible: async () => [],
};

function confirmTool(seen: unknown[], resumeSchema: z.ZodType = z.object({ confirmed: z.boolean() })) {
  return createTool({
    id: 'confirm',
    description: 'Asks the user to confirm',
    inputSchema: z.object({}),
    resumeSchema,
    execute: async (_input, context) => {
      if (!context?.agent?.resumeData) return context?.agent?.suspend?.({ question: 'Confirm?' });
      seen.push({ ...context.agent.resumeData, tenant: context.requestContext?.get('tenant') });
      return { ok: true };
    },
  });
}

function startProcess(
  engine: Engine,
  storage: InMemoryStore,
  seen: unknown[],
  overrides?: AgentOverrides,
  withFga = false,
) {
  const model = new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      const parts: LanguageModelV2StreamPart[] = prompt.some(message => message.role === 'tool')
        ? [
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'done' },
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: 'stop', usage },
          ]
        : [
            { type: 'tool-call', toolCallId: 'call-1', toolName: 'confirm', input: '{}' },
            { type: 'finish', finishReason: 'tool-calls', usage },
          ];
      return {
        stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
          { type: 'stream-start', warnings: [] },
          ...parts,
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  });
  const agent = new Agent({
    id: 'confirmer',
    name: 'confirmer',
    instructions: 'Confirm.',
    model,
    tools: { confirm: confirmTool(seen) },
    ...overrides,
  });
  const pubsub = new EventEmitterPubSub();
  pubsubs.push(pubsub);
  const durable = engine === 'durable' ? createDurableAgent({ agent, pubsub }) : createEventedAgent({ agent, pubsub });
  new Mastra({ agents: { confirmer: durable }, storage, logger: false, server: withFga ? { fga } : undefined });
  return durable;
}

function tenant(name: string, userId?: string) {
  return new RequestContext<unknown>([['tenant', name], ...(userId ? [['user', { id: userId }] as const] : [])]);
}

async function drain(stream: { fullStream: AsyncIterable<ChunkType> }) {
  const text: string[] = [];
  for await (const chunk of stream.fullStream) if (chunk.type === 'text-delta') text.push(chunk.payload.text);
  return text.join('');
}

async function suspend(engine: Engine, overrides?: (seen: unknown[]) => AgentOverrides, withFga = false) {
  globalRunRegistry.clear();
  const storage = new InMemoryStore();
  const seen: unknown[] = [];
  const agent = startProcess(engine, storage, seen, overrides?.(seen), withFga);
  const started = await agent.stream('go', {
    requestContext: tenant('original', withFga ? 'allowed' : undefined),
    closeOnSuspend: true,
  });
  await drain(started);
  const workflows = (await storage.getStore('workflows'))!;
  await vi.waitFor(async () => {
    const snapshot = await workflows.loadWorkflowSnapshot({
      workflowName: DurableStepIds.AGENTIC_LOOP,
      runId: started.runId,
    });
    expect(snapshot?.status).toBe('suspended');
  });
  return { agent, storage, seen, runId: started.runId };
}

async function suspendIn(mode: 'warm' | 'cold', engine: Engine, withFga = false) {
  const run = await suspend(engine, undefined, withFga);
  if (mode === 'warm') return run;
  globalRunRegistry.clear();
  return { ...run, agent: startProcess(engine, run.storage, run.seen, undefined, withFga) };
}

afterEach(async () => {
  globalRunRegistry.clear();
  await Promise.allSettled(pubsubs.splice(0).map(pubsub => pubsub.close()));
});

describe.each(['durable', 'evented'] as const)(
  '%s agent resume with data that fails the resumeSchema (#28229)',
  engine => {
    it.each([
      ['warm', false],
      ['cold', false],
    ] as const)(
      '%s (untilIdle: %s): rejects without touching the run, and a corrected retry sees the original context',
      async (mode, untilIdle) => {
        const run = await suspendIn(mode, engine);
        const requestContext = mode === 'cold' ? tenant('rejected') : undefined;

        await expect(
          run.agent.resume(run.runId, { confirmed: 'yes' }, { untilIdle, requestContext }),
        ).rejects.toMatchObject({ id: 'AGENT_RESUME_INVALID_DATA' });
        expect(run.seen).toEqual([]);
        if (mode === 'warm') expect(globalRunRegistry.get(run.runId)?.requestContext?.get('tenant')).toBe('original');
        else expect(globalRunRegistry.get(run.runId)).toBeUndefined();

        expect(await drain(await run.agent.resumeStream({ confirmed: true }, { runId: run.runId }))).toBe('done');
        expect(run.seen).toEqual([{ confirmed: true, tenant: 'original' }]);
      },
    );

    it.each(['warm', 'cold'] as const)(
      '%s: rejects a toolCallId that names no suspended call, and a retry with the right one resumes',
      async mode => {
        const run = await suspendIn(mode, engine);

        for (const toolCallId of ['call-unknown', 'toString', '__proto__']) {
          for (const resumeData of [{ confirmed: 'yes' }, { confirmed: true }]) {
            await expect(run.agent.resume(run.runId, resumeData, { toolCallId })).rejects.toMatchObject({
              id: 'AGENT_RESUME_TOOL_CALL_NOT_SUSPENDED',
            });
          }
        }
        expect(run.seen).toEqual([]);
        if (mode === 'warm') expect(globalRunRegistry.get(run.runId)?.requestContext?.get('tenant')).toBe('original');
        else expect(globalRunRegistry.get(run.runId)).toBeUndefined();

        const retried = await run.agent.resumeStream({ confirmed: true }, { runId: run.runId, toolCallId: 'call-1' });
        expect(await drain(retried)).toBe('done');
        expect(run.seen).toEqual([{ confirmed: true, tenant: 'original' }]);
      },
    );

    it.each(['warm', 'cold'] as const)('%s: reports an authorization denial before invalid resume data', async mode => {
      const run = await suspendIn(mode, engine, true);

      await expect(
        run.agent.resumeStream({ confirmed: 'yes' }, { runId: run.runId, requestContext: tenant('other', 'denied') }),
      ).rejects.toThrow(FGADeniedError);
    });

    it.each(
      (['warm', 'cold'] as const).flatMap(mode =>
        (['unknown tool call', 'invalid data', 'denied'] as const).map(reason => ({ mode, reason })),
      ),
    )(
      "$mode, $reason: a rejected resume leaves the caller's request context as it was (#32663)",
      async ({ mode, reason }) => {
        const run = await suspendIn(mode, engine, true);
        const callerMemory = { resourceId: 'caller' };
        const requestContext = new RequestContext<unknown>([
          ['user', { id: reason === 'denied' ? 'denied' : 'allowed' }],
          ['caller', 'value'],
          ['MastraMemory', callerMemory],
        ]);
        const before = [...requestContext.entries()];

        await expect(
          run.agent.resume(
            run.runId,
            { confirmed: reason === 'invalid data' ? 'yes' : true },
            { requestContext, toolCallId: reason === 'unknown tool call' ? 'call-unknown' : 'call-1' },
          ),
        ).rejects.toThrow();

        expect([...requestContext.entries()]).toEqual(before);
        expect(requestContext.get('MastraMemory')).toBe(callerMemory);

        const retried = await run.agent.resumeStream(
          { confirmed: true },
          {
            runId: run.runId,
            toolCallId: 'call-1',
            requestContext: new RequestContext<unknown>([['user', { id: 'allowed' }]]),
          },
        );
        expect(await drain(retried)).toBe('done');
        expect(run.seen).toEqual([{ confirmed: true, tenant: 'original' }]);
      },
    );

    it('cold untilIdle: leaves a resume whose re-entry rebuilds the tool to the tool-call step', async () => {
      const run = await suspend(engine);
      globalRunRegistry.clear();
      let resolved = 0;
      const agent = startProcess(engine, run.storage, run.seen, {
        tools: () => ({
          confirm:
            resolved++ === 0 ? confirmTool(run.seen) : confirmTool(run.seen, z.object({ confirmed: z.string() })),
        }),
      });

      const result = await agent.resume(
        run.runId,
        { confirmed: 'yes' },
        { untilIdle: true, requestContext: tenant('strict') },
      );
      expect(result.runId).toBe(run.runId);
      result.cleanup();
    });

    describe('warm resumes validate the tools rebuilt for the resuming call (#31588)', () => {
      it('a resume whose request context rebuilds the tool with another schema', async () => {
        const run = await suspend(engine, seen => ({
          tools: ({ requestContext }) => ({
            confirm:
              requestContext.get('tenant') === 'strict'
                ? confirmTool(seen, z.object({ confirmed: z.string() }))
                : confirmTool(seen),
          }),
        }));

        const resumed = await run.agent.resumeStream(
          { confirmed: 'yes' },
          { runId: run.runId, requestContext: tenant('strict') },
        );
        expect(await drain(resumed)).toBe('done');
        expect(run.seen).toEqual([{ confirmed: 'yes', tenant: 'strict' }]);
      });

      it('a call-time toolset that shadows the suspended tool', async () => {
        const run = await suspend(engine);
        const replacementSeen: unknown[] = [];
        const toolsets = {
          replacement: { confirm: confirmTool(replacementSeen, z.object({ confirmed: z.string() })) },
        };

        await expect(run.agent.resumeStream({ confirmed: true }, { runId: run.runId, toolsets })).rejects.toMatchObject(
          {
            id: 'AGENT_RESUME_INVALID_DATA',
          },
        );
        expect(globalRunRegistry.get(run.runId)?.requestContext?.get('tenant')).toBe('original');

        expect(await drain(await run.agent.resumeStream({ confirmed: 'yes' }, { runId: run.runId, toolsets }))).toBe(
          'done',
        );
        expect(run.seen).toEqual([]);
        expect(replacementSeen).toEqual([{ confirmed: 'yes', tenant: 'original' }]);
      });

      it('a dynamic tools resolver that now changes schema', async () => {
        let resolved = 0;
        const run = await suspend(engine, seen => ({
          tools: () =>
            ++resolved === 1
              ? { confirm: confirmTool(seen) }
              : { confirm: confirmTool(seen, z.object({ confirmed: z.string() })) },
        }));

        await expect(run.agent.resumeStream({ confirmed: true }, { runId: run.runId })).rejects.toMatchObject({
          id: 'AGENT_RESUME_INVALID_DATA',
        });
        expect(run.seen).toEqual([]);

        expect(await drain(await run.agent.resumeStream({ confirmed: 'yes' }, { runId: run.runId }))).toBe('done');
        expect(run.seen).toEqual([{ confirmed: 'yes', tenant: 'original' }]);
      });

      it('a dynamic tools resolver that now throws', async () => {
        let resolved = 0;
        const run = await suspend(engine, seen => ({
          tools: () => {
            if (++resolved === 1) return { confirm: confirmTool(seen) };
            throw new Error('resolver unavailable');
          },
        }));

        await expect(run.agent.resumeStream({ confirmed: true }, { runId: run.runId })).rejects.toThrow(
          'resolver unavailable',
        );
        expect(run.seen).toEqual([]);
        expect(globalRunRegistry.get(run.runId)?.requestContext?.get('tenant')).toBe('original');
      });

      it('a resume whose resolver throws for its caller leaves a context-free retry on the run tenant', async () => {
        const run = await suspend(engine, seen => ({
          tools: ({ requestContext }) => {
            if (requestContext.get('tenant') === 'rejected') throw new Error('resolver unavailable');
            return { confirm: confirmTool(seen) };
          },
        }));

        await expect(
          run.agent.resumeStream({ confirmed: true }, { runId: run.runId, requestContext: tenant('rejected') }),
        ).rejects.toThrow('resolver unavailable');
        expect(run.seen).toEqual([]);
        expect(globalRunRegistry.get(run.runId)?.requestContext?.get('tenant')).toBe('original');

        expect(await drain(await run.agent.resumeStream({ confirmed: true }, { runId: run.runId }))).toBe('done');
        expect(run.seen).toEqual([{ confirmed: true, tenant: 'original' }]);
      });

      it('a processor that replaces an assigned tool under the same name', async () => {
        const run = await suspend(engine, seen => ({
          tools: { confirm: confirmTool(seen, z.object({ confirmed: z.string() })) },
          inputProcessors: [
            {
              id: 'replace-confirm',
              processInputStep: ({ tools }: { tools?: Record<string, unknown> }) => ({
                tools: { ...tools, confirm: confirmTool(seen) },
              }),
            },
          ],
        }));

        expect(await drain(await run.agent.resumeStream({ confirmed: true }, { runId: run.runId }))).toBe('done');
        expect(run.seen).toEqual([{ confirmed: true, tenant: 'original' }]);
      });
    });
  },
);

describe.each(['durable', 'evented'] as const)(
  '%s agent: a hook suspending with its own resumeSchema (#33166)',
  engine => {
    it('validates the reply against the hook schema, not the tool schema', async () => {
      const run = await suspend(engine, () => ({
        tools: {
          confirm: createTool({
            id: 'confirm',
            description: 'Asks the user to confirm',
            inputSchema: z.object({}),
            resumeSchema: z.object({ confirmed: z.boolean() }),
            execute: async () => ({ ok: true }),
          }),
        },
        hooks: {
          beforeToolCall: ({ context }: any) => {
            const decision = context?.resumeData?.decision;
            if (decision) return { proceed: false as const, output: { shown: decision === 'show' } };
          },
          afterToolCall: async ({ context }: any) => {
            if (context?.resumeData) return;
            await context.suspend(
              { question: 'Show it?' },
              {
                resumeSchema: {
                  type: 'object',
                  properties: { decision: { type: 'string', enum: ['show', 'hide'] } },
                  required: ['decision'],
                },
              },
            );
          },
        } as any,
      }));

      await expect(run.agent.resume(run.runId, { confirmed: true, decision: 'other' })).rejects.toMatchObject({
        id: 'AGENT_RESUME_INVALID_DATA',
      });
      expect(await drain(await run.agent.resumeStream({ decision: 'show' }, { runId: run.runId }))).toBe('done');
    });
  },
);
