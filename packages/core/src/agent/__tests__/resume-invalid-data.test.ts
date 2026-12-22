import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { Mastra } from '../../mastra';
import { MASTRA_VERSIONS_KEY, RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { convertArrayToReadableStream, MockLanguageModelV2 } from './mock-model';

function createModel() {
  let calls = 0;
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  return new MockLanguageModelV2({
    doGenerate: async () => {
      calls++;
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        usage,
        finishReason: calls === 1 ? 'tool-calls' : 'stop',
        content:
          calls === 1
            ? [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'ask', input: '{}' }]
            : [{ type: 'text', text: 'done' }],
      } as any;
    },
    doStream: async () => {
      calls++;
      const parts: any[] =
        calls === 1
          ? [
              { type: 'tool-call', toolCallId: 'call-1', toolName: 'ask', input: '{}', providerExecuted: false },
              {
                type: 'finish',
                finishReason: 'tool-calls',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              },
            ]
          : [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'done' },
              { type: 'text-end', id: 't' },
              { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
            ];
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }, ...parts]),
      };
    },
  });
}

function createAsk() {
  return createTool({
    id: 'ask',
    description: 'Ask a person',
    inputSchema: z.object({}),
    resumeSchema: z.object({ answer: z.string() }),
    execute: async (_input, { agent }) => {
      if (!agent?.resumeData) return agent!.suspend({ question: 'which one?' });
      return { answer: (agent.resumeData as { answer: string }).answer };
    },
  });
}

function setup(tools: Record<string, any> = { ask: createAsk() }) {
  const agent = new Agent({ id: 'asker', name: 'asker', instructions: 'ask', model: createModel(), tools });
  new Mastra({ agents: { asker: agent }, storage: new InMemoryStore(), logger: false });
  return agent;
}

describe('resume with data that fails the tool resumeSchema', () => {
  for (const method of ['resumeGenerate', 'resumeStream'] as const) {
    it(`${method}() rejects and leaves the run suspended`, async () => {
      const agent = setup();
      const first = await (await agent.stream('go')).getFullOutput();
      expect(first.finishReason).toBe('suspended');
      const runId = first.runId!;

      await expect(
        method === 'resumeStream'
          ? agent.resumeStream({ nope: 1 }, { runId }).then(s => s.getFullOutput())
          : agent.resumeGenerate({ nope: 1 }, { runId }),
      ).rejects.toMatchObject({ id: 'AGENT_RESUME_INVALID_DATA' });
      expect((await agent.listSuspendedRuns()).total).toBe(1);

      const resumed = await (await agent.resumeStream({ answer: 'the blue one' }, { runId })).getFullOutput();
      expect(resumed.text).toBe('done');
    });
  }

  it('validates a tool passed through toolsets', async () => {
    const agent = setup({});
    const toolsets = { extra: { ask: createAsk() } };
    const first = await (await agent.stream('go', { toolsets })).getFullOutput();
    expect(first.finishReason).toBe('suspended');
    const runId = first.runId!;

    await expect(agent.resumeGenerate({ nope: 1 }, { runId, toolsets })).rejects.toMatchObject({
      id: 'AGENT_RESUME_INVALID_DATA',
    });
    expect((await agent.listSuspendedRuns()).total).toBe(1);
  });

  it("keeps the tool's own refinements when the suspension advertised the tool's schema", async () => {
    const answers: string[] = [];
    const agent = setup({
      ask: createTool({
        id: 'ask',
        description: 'Ask a person',
        inputSchema: z.object({}),
        resumeSchema: z.object({ answer: z.string() }).refine(v => v.answer !== 'bad', 'not that one'),
        execute: async (_input, { agent }) => {
          if (!agent?.resumeData) return agent!.suspend({ question: 'which one?' });
          answers.push((agent.resumeData as { answer: string }).answer);
          return { answer: (agent.resumeData as { answer: string }).answer };
        },
      }),
    });
    const first = await (await agent.stream('go')).getFullOutput();
    expect(first.finishReason).toBe('suspended');
    await expect(
      agent.resumeStream({ answer: 'bad' }, { runId: first.runId! }).then(s => s.getFullOutput()),
    ).rejects.toMatchObject({ id: 'AGENT_RESUME_INVALID_DATA' });
    expect((await agent.listSuspendedRuns()).total).toBe(1);
    expect(answers).toEqual([]);
    expect((await (await agent.resumeStream({ answer: 'good' }, { runId: first.runId! })).getFullOutput()).text).toBe(
      'done',
    );
    expect(answers).toEqual(['good']);
  });

  describe('a hook that suspends with its own resumeSchema (#33166)', () => {
    const resumeDataOf = (context: any) => context?.resumeData ?? context?.agent?.resumeData;
    const decisionSchema = {
      type: 'object',
      properties: { decision: { type: 'string', enum: ['show', 'hide'] } },
      required: ['decision'],
    };
    function setupHooked(hookResumeSchema: Record<string, unknown> = decisionSchema) {
      const agent = new Agent({
        id: 'asker',
        name: 'asker',
        instructions: 'ask',
        model: createModel(),
        tools: {
          ask: createTool({
            id: 'ask',
            description: 'Ask a person',
            inputSchema: z.object({}),
            resumeSchema: z.object({ answer: z.string() }),
            execute: async () => ({ answer: 'blue' }),
          }),
        },
        hooks: {
          beforeToolCall: ({ context }: any) => {
            const decision = (resumeDataOf(context) as { decision?: string } | undefined)?.decision;
            if (decision) return { proceed: false as const, output: { shown: decision === 'show' } };
          },
          afterToolCall: async ({ context }: any) => {
            if (resumeDataOf(context)) return;
            await (context.suspend ?? context.agent.suspend)(
              { question: 'Show the answer?' },
              { resumeSchema: hookResumeSchema },
            );
          },
        },
      } as any);
      const mastra = new Mastra({ agents: { asker: agent }, storage: new InMemoryStore(), logger: false });
      return { agent, mastra };
    }

    for (const method of ['resumeGenerate', 'resumeStream'] as const) {
      it(`${method}() validates against the hook's schema`, async () => {
        const { agent } = setupHooked();
        const first = await (await agent.stream('go')).getFullOutput();
        expect(first.finishReason).toBe('suspended');
        const runId = first.runId!;

        await expect(
          method === 'resumeStream'
            ? agent.resumeStream({ answer: 'blue', decision: 'other' }, { runId }).then(s => s.getFullOutput())
            : agent.resumeGenerate({ answer: 'blue', decision: 'other' }, { runId }),
        ).rejects.toMatchObject({ id: 'AGENT_RESUME_INVALID_DATA' });
        expect((await agent.listSuspendedRuns()).total).toBe(1);

        const resumed: any =
          method === 'resumeStream'
            ? await (await agent.resumeStream({ decision: 'show' }, { runId })).getFullOutput()
            : await agent.resumeGenerate({ decision: 'show' }, { runId });
        expect(JSON.stringify(resumed.toolResults)).toContain('"shown":true');
        expect(resumed.finishReason).not.toBe('suspended');
        expect((await agent.listSuspendedRuns()).total).toBe(0);
      });
    }

    it('rejects a reply that only satisfies the hook schema after tool-input key aliasing', async () => {
      const { agent } = setupHooked({
        type: 'object',
        properties: { prompt: { type: 'string' } },
        required: ['prompt'],
      });
      const first = await (await agent.stream('go')).getFullOutput();
      expect(first.finishReason).toBe('suspended');
      await expect(
        agent.resumeStream({ query: 'ok' }, { runId: first.runId! }).then(s => s.getFullOutput()),
      ).rejects.toMatchObject({ id: 'AGENT_RESUME_INVALID_DATA' });
      expect((await agent.listSuspendedRuns()).total).toBe(1);
    });

    for (const method of ['resumeGenerate', 'resumeStream'] as const) {
      it(`${method}() validates against the hook's schema on a version-pinned run`, async () => {
        const { agent, mastra } = setupHooked();
        const applyStoredOverrides = vi.fn(async (a: Agent, selector: any) => {
          const fork = a.__fork();
          fork.__setRawConfig({ ...(a.toRawConfig() ?? {}), resolvedVersionId: selector.versionId ?? 'v1' });
          return fork;
        });
        vi.spyOn(mastra, 'getEditor').mockReturnValue({ agent: { applyStoredOverrides } } as any);
        const requestContext = new RequestContext();
        requestContext.set(MASTRA_VERSIONS_KEY, { agents: { asker: { status: 'published' } } });

        const first = await (await agent.stream('go', { requestContext })).getFullOutput();
        expect(first.finishReason).toBe('suspended');
        const runId = first.runId!;

        const resume = (data: unknown) =>
          method === 'resumeStream'
            ? agent.resumeStream(data, { runId, requestContext }).then(s => s.getFullOutput())
            : agent.resumeGenerate(data, { runId, requestContext });

        await expect(resume({ answer: 'blue', decision: 'other' })).rejects.toMatchObject({
          id: 'AGENT_RESUME_INVALID_DATA',
        });
        expect((await agent.listSuspendedRuns()).total).toBe(1);

        const resumed: any = await resume({ decision: 'show' });
        expect(JSON.stringify(resumed.toolResults)).toContain('"shown":true');
        expect((await agent.listSuspendedRuns()).total).toBe(0);
        expect(applyStoredOverrides.mock.calls.some(([, sel]) => sel?.versionId === 'v1')).toBe(true);
      });
    }
  });
});
