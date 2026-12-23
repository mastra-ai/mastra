import type { LanguageModelV2Prompt } from '@internal/ai-sdk-v5/provider';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent';
import {
  createDelegationRefRegistry,
  formatDelegationRefTrailer,
  PENDING_SUB_AGENT_TOOL_CALLS_PREFIX,
  resolveDelegationRefs,
  restoreDelegationRefs,
} from '../delegation-refs';

const EXPLORER_FINDING = 'Token refresh bug is in src/auth/refresh.ts:88 — the expiry check uses `<` instead of `<=`.';

function textStream(text: string) {
  return convertArrayToReadableStream([
    { type: 'stream-start', warnings: [] },
    { type: 'response-metadata', id: 'id', modelId: 'mock', timestamp: new Date(0) },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: text },
    { type: 'text-end', id: 't' },
    { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
  ]);
}

function toolCallStream(toolName: string, input: Record<string, unknown>, toolCallId: string) {
  return convertArrayToReadableStream([
    { type: 'stream-start', warnings: [] },
    { type: 'response-metadata', id: 'id', modelId: 'mock', timestamp: new Date(0) },
    { type: 'tool-call', toolCallId, toolName, input: JSON.stringify(input) },
    { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
  ]);
}

function makeSubAgentModel(reply: string, prompts: LanguageModelV2Prompt[]) {
  return new MockLanguageModelV2({
    doGenerate: async options => {
      prompts.push(options.prompt);
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'stop' as const,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        content: [{ type: 'text' as const, text: reply }],
        warnings: [],
      };
    },
    doStream: async options => {
      prompts.push(options.prompt);
      return { rawCall: { rawPrompt: null, rawSettings: {} }, warnings: [], stream: textStream(reply) };
    },
  });
}

/** Supervisor that issues the given tool calls one per step, then replies "Done". */
function makeSupervisorModel(
  calls: Array<{ toolName: string; input: Record<string, unknown> }>,
  prompts: LanguageModelV2Prompt[],
) {
  let step = 0;
  return new MockLanguageModelV2({
    doGenerate: async options => {
      prompts.push(options.prompt);
      const call = calls[step];
      step++;
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: call ? ('tool-calls' as const) : ('stop' as const),
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        content: call
          ? [
              {
                type: 'tool-call' as const,
                toolCallId: `call-${step}`,
                toolName: call.toolName,
                input: JSON.stringify(call.input),
              },
            ]
          : [{ type: 'text' as const, text: 'Done' }],
        warnings: [],
      };
    },
    doStream: async options => {
      prompts.push(options.prompt);
      const call = calls[step];
      step++;
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: call ? toolCallStream(call.toolName, call.input, `call-${step}`) : textStream('Done'),
      };
    },
  });
}

function userText(prompt: LanguageModelV2Prompt): string {
  return prompt
    .filter(m => m.role === 'user')
    .flatMap(m => (Array.isArray(m.content) ? m.content : []))
    .map(p => (p.type === 'text' ? p.text : ''))
    .join('\n');
}

function toolResultTexts(prompt: LanguageModelV2Prompt): string[] {
  return prompt
    .filter(m => m.role === 'tool')
    .flatMap(m => m.content)
    .map(p => {
      if (p.type !== 'tool-result') return '';
      const out = p.output as { type: string; value: unknown };
      return out.type === 'text' ? String(out.value) : JSON.stringify(out.value);
    });
}

function buildAgents(
  calls: Array<{ toolName: string; input: Record<string, unknown> }>,
  opts: { explorerReply?: string } = {},
) {
  const explorerPrompts: LanguageModelV2Prompt[] = [];
  const implementerPrompts: LanguageModelV2Prompt[] = [];
  const supervisorPrompts: LanguageModelV2Prompt[] = [];

  const explorer = new Agent({
    id: 'explorer',
    name: 'explorer',
    description: 'Explores the codebase',
    instructions: 'Explore.',
    model: makeSubAgentModel(opts.explorerReply ?? EXPLORER_FINDING, explorerPrompts),
  });
  const implementer = new Agent({
    id: 'implementer',
    name: 'implementer',
    description: 'Implements fixes',
    instructions: 'Implement.',
    model: makeSubAgentModel('Fixed.', implementerPrompts),
  });
  const supervisor = new Agent({
    id: 'supervisor',
    name: 'supervisor',
    instructions: 'Delegate.',
    model: makeSupervisorModel(calls, supervisorPrompts),
    agents: { explorer, implementer },
  });

  return { supervisor, explorer, implementer, explorerPrompts, implementerPrompts, supervisorPrompts };
}

describe('delegation result references — helpers', () => {
  it('mints deterministic per-agent ids', () => {
    const registry = createDelegationRefRegistry();
    expect(registry.register('explorer', 'a')).toBe('explorer-1');
    expect(registry.register('explorer', 'b')).toBe('explorer-2');
    expect(registry.register('implementer', 'c')).toBe('implementer-1');
    expect(registry.get('explorer-2')).toEqual({ text: 'b', agentName: 'explorer' });
  });

  it('returns the prompt unchanged when no refs are given', () => {
    const registry = createDelegationRefRegistry();
    expect(resolveDelegationRefs(registry, undefined, 'p')).toEqual({ prompt: 'p', missing: [], resolved: [] });
    expect(resolveDelegationRefs(registry, [], 'p')).toEqual({ prompt: 'p', missing: [], resolved: [] });
  });

  it('prepends labeled blocks in order and keeps the prompt last', () => {
    const registry = createDelegationRefRegistry();
    registry.register('explorer', 'first');
    registry.register('explorer', 'second');
    const { prompt, resolved } = resolveDelegationRefs(
      registry,
      ['explorer-2', { ref: 'explorer-1', as: 'earlier', note: 'see "this" <ok>' }],
      'Now fix it',
    );
    expect(resolved).toEqual(['explorer-2', 'explorer-1']);
    expect(prompt.indexOf('second')).toBeLessThan(prompt.indexOf('first'));
    expect(prompt.endsWith('\n\nNow fix it')).toBe(true);
    expect(prompt).toContain('ref="explorer-2" from="explorer"');
    expect(prompt).toContain('as="earlier" note="see &quot;this&quot; &lt;ok&gt;"');
  });

  it('skips unknown refs and reports them', () => {
    const registry = createDelegationRefRegistry();
    registry.register('explorer', 'x');
    const res = resolveDelegationRefs(registry, ['nope', 'explorer-1'], 'p');
    expect(res.missing).toEqual(['nope']);
    expect(res.resolved).toEqual(['explorer-1']);
    expect(res.prompt).toContain('x');

    const onlyMissing = resolveDelegationRefs(registry, ['nope'], 'p');
    expect(onlyMissing).toEqual({ prompt: 'p', missing: ['nope'], resolved: [] });
  });

  it('uses a fresh frame tag per block so a result cannot close another block', () => {
    const registry = createDelegationRefRegistry();
    registry.register('explorer', 'a');
    registry.register('explorer', 'b');
    const { prompt } = resolveDelegationRefs(registry, ['explorer-1', 'explorer-2'], 'p');
    const tags = [...prompt.matchAll(/<(delegation_result_[0-9a-f]+) /g)].map(m => m[1]);
    expect(tags).toHaveLength(2);
    expect(tags[0]).not.toBe(tags[1]);

    const again = resolveDelegationRefs(registry, ['explorer-1'], 'p').prompt;
    expect(again).not.toContain(tags[0]!);
  });
});

describe('delegation result references — restoring from the conversation', () => {
  const toolResult = (toolName: string, output: unknown) => ({
    role: 'tool',
    content: [{ type: 'tool-result', toolCallId: `${toolName}-call`, toolName, output }],
  });

  it('restores refs and continues numbering past the highest one', () => {
    const registry = createDelegationRefRegistry();
    restoreDelegationRefs(registry, [
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      toolResult('agent-explorer', { type: 'text', value: `first${formatDelegationRefTrailer('explorer-1')}` }),
      toolResult('agent-explorer', { type: 'text', value: `third${formatDelegationRefTrailer('explorer-3')}` }),
    ]);

    expect(registry.get('explorer-1')).toEqual({ text: 'first', agentName: 'explorer' });
    expect(registry.get('explorer-3')).toEqual({ text: 'third', agentName: 'explorer' });
    expect(registry.register('explorer', 'next')).toBe('explorer-4');
    expect(registry.register('implementer', 'other')).toBe('implementer-1');
  });

  it('strips the pending tool-call note and reads raw results', () => {
    const registry = createDelegationRefRegistry();
    restoreDelegationRefs(registry, [
      toolResult('agent-explorer', {
        type: 'text',
        value: `partial${PENDING_SUB_AGENT_TOOL_CALLS_PREFIX}clientTool({}).]${formatDelegationRefTrailer('explorer-1')}`,
      }),
      toolResult('agent-implementer', { type: 'json', value: { text: 'raw', ref: 'implementer-2' } }),
    ]);

    expect(registry.get('explorer-1')?.text).toBe('partial');
    expect(registry.get('implementer-2')).toEqual({ text: 'raw', agentName: 'implementer' });
  });

  it('keeps a quoted pending tool-call prefix that the framework did not append', () => {
    const registry = createDelegationRefRegistry();
    const quoted = `The note reads:${PENDING_SUB_AGENT_TOOL_CALLS_PREFIX}foo.]\nThat was all.`;
    restoreDelegationRefs(registry, [
      toolResult('agent-explorer', { type: 'text', value: `${quoted}${formatDelegationRefTrailer('explorer-1')}` }),
    ]);
    expect(registry.get('explorer-1')?.text).toBe(quoted);
  });

  it('restores refs for agent keys the tool name had to reformat', () => {
    const registry = createDelegationRefRegistry();
    restoreDelegationRefs(registry, [
      toolResult('agent-research_agent', {
        type: 'text',
        value: `found${formatDelegationRefTrailer('research agent-2')}`,
      }),
    ]);
    expect(registry.get('research agent-2')).toEqual({ text: 'found', agentName: 'research agent' });
    expect(registry.register('research agent', 'next')).toBe('research agent-3');
  });

  it('ignores results without a ref, from other tools, or with a ref for another agent', () => {
    const registry = createDelegationRefRegistry();
    restoreDelegationRefs(registry, [
      toolResult('agent-explorer', { type: 'text', value: 'no ref here' }),
      toolResult('search', { type: 'text', value: `x${formatDelegationRefTrailer('search-1')}` }),
      toolResult('agent-explorer', { type: 'text', value: `x${formatDelegationRefTrailer('implementer-5')}` }),
      toolResult('agent-explorer', { type: 'text', value: `x${formatDelegationRefTrailer('explorer-0')}` }),
    ]);

    expect(registry.get('search-1')).toBeUndefined();
    expect(registry.get('implementer-5')).toBeUndefined();
    expect(registry.get('explorer-0')).toBeUndefined();
    expect(registry.register('explorer', 'a')).toBe('explorer-1');
    expect(registry.register('implementer', 'b')).toBe('implementer-1');
  });

  it('keeps a result already in the registry', () => {
    const registry = createDelegationRefRegistry();
    registry.register('explorer', 'live');
    restoreDelegationRefs(registry, [
      toolResult('agent-explorer', { type: 'text', value: `stale${formatDelegationRefTrailer('explorer-1')}` }),
    ]);
    expect(registry.get('explorer-1')?.text).toBe('live');
  });

  it('leaves an ID that history gives two different results unresolvable but still skips past it', () => {
    const registry = createDelegationRefRegistry();
    restoreDelegationRefs(registry, [
      toolResult('agent-explorer', { type: 'text', value: `turn one${formatDelegationRefTrailer('explorer-1')}` }),
      toolResult('agent-explorer', { type: 'text', value: `turn two${formatDelegationRefTrailer('explorer-1')}` }),
      toolResult('agent-explorer', { type: 'text', value: `same${formatDelegationRefTrailer('explorer-2')}` }),
      toolResult('agent-explorer', { type: 'text', value: `same${formatDelegationRefTrailer('explorer-2')}` }),
    ]);

    expect(registry.get('explorer-1')).toBeUndefined();
    expect(registry.get('explorer-2')?.text).toBe('same');
    expect(registry.register('explorer', 'next')).toBe('explorer-3');
  });

  it('changes nothing when reading the conversation fails partway', () => {
    const registry = createDelegationRefRegistry();
    const broken = {
      role: 'tool',
      get content(): unknown {
        throw new Error('unreadable message');
      },
    };
    expect(() =>
      restoreDelegationRefs(registry, [
        toolResult('agent-explorer', { type: 'text', value: `first${formatDelegationRefTrailer('explorer-4')}` }),
        broken,
      ]),
    ).toThrow('unreadable message');

    expect(registry.get('explorer-4')).toBeUndefined();
    expect(registry.register('explorer', 'next')).toBe('explorer-1');
  });
});

describe('delegation result references — agent integration', () => {
  it('is off by default: no contextFromRefs in the schema and no [ref:] trailer', async () => {
    const { supervisor, supervisorPrompts } = buildAgents([
      { toolName: 'agent-explorer', input: { prompt: 'Find the bug' } },
    ]);
    await supervisor.generate('go', { maxSteps: 3 });

    const results = toolResultTexts(supervisorPrompts[1]!);
    expect(results[0]).toBe(EXPLORER_FINDING);
    expect(results[0]).not.toContain('[ref:');

    // `listTools()` only reports user-registered tools; the derived `agent-*`
    // delegation tools come from `getToolsForExecution()`, so assert there.
    const offTools = await supervisor.getToolsForExecution({});
    const offSchema = JSON.stringify(offTools['agent-explorer']!.parameters);
    expect(offSchema).toContain('prompt');
    expect(offSchema).not.toContain('contextFromRefs');

    const onTools = await supervisor.getToolsForExecution({ delegation: { enableResultReferences: true } });
    expect(JSON.stringify(onTools['agent-explorer']!.parameters)).toContain('contextFromRefs');
  });

  it('does not mint a reference for a background delegation', async () => {
    const { supervisor, implementerPrompts } = buildAgents([]);
    const tools = await supervisor.getToolsForExecution({ delegation: { enableResultReferences: true } });
    const explorerTool = tools['agent-explorer']!;
    const implementerTool = tools['agent-implementer']!;

    // The tool-call step marks dispatched background work with `isBackgroundTask`.
    const bg = (await explorerTool.execute!({ prompt: 'Find the bug' }, {
      toolCallId: 'bg-1',
      messages: [],
      isBackgroundTask: true,
    } as any)) as { text: string; ref?: string };
    expect(bg.text).toBe(EXPLORER_FINDING);
    expect(bg.ref).toBeUndefined();

    // Nothing was registered, so a later reference to explorer-1 is unknown and skipped.
    await implementerTool.execute!({ prompt: 'Fix it', contextFromRefs: ['explorer-1'] }, {
      toolCallId: 'fg-1',
      messages: [],
    } as any);
    expect(userText(implementerPrompts[0]!)).not.toContain(EXPLORER_FINDING);

    // Same tool, foreground: the ref is minted.
    const fg = (await explorerTool.execute!({ prompt: 'Find the bug' }, {
      toolCallId: 'fg-2',
      messages: [],
    } as any)) as { text: string; ref?: string };
    expect(fg.ref).toBe('explorer-1');
  });

  it('runs the delegation as before when the conversation cannot be read for restoring', async () => {
    const { supervisor, implementerPrompts } = buildAgents([]);
    const tools = await supervisor.getToolsForExecution({ delegation: { enableResultReferences: true } });
    const result = (await tools['agent-implementer']!.execute!({ prompt: 'Fix it', contextFromRefs: ['explorer-1'] }, {
      toolCallId: 'fg-1',
      messages: [
        {
          role: 'tool',
          get content(): unknown {
            throw new Error('unreadable message');
          },
        },
      ],
    } as any)) as { text: string; ref?: string };

    expect(userText(implementerPrompts[0]!)).toContain('Fix it');
    expect(result.ref).toBe('implementer-1');
  });

  it('supports the { ref, as, note } form', async () => {
    const { supervisor, implementerPrompts } = buildAgents([
      { toolName: 'agent-explorer', input: { prompt: 'Find the bug' } },
      {
        toolName: 'agent-implementer',
        input: {
          prompt: 'Fix it',
          contextFromRefs: [{ ref: 'explorer-1', as: 'investigation', note: 'the bug location' }],
        },
      },
    ]);
    await supervisor.generate('go', { maxSteps: 4, delegation: { enableResultReferences: true } });
    expect(userText(implementerPrompts[0]!)).toContain('as="investigation" note="the bug location"');
  });

  it('continues the delegation when a ref is unknown', async () => {
    const { supervisor, implementerPrompts } = buildAgents([
      { toolName: 'agent-implementer', input: { prompt: 'Fix it', contextFromRefs: ['explorer-9'] } },
    ]);
    await supervisor.generate('go', { maxSteps: 3, delegation: { enableResultReferences: true } });
    expect(userText(implementerPrompts[0]!).endsWith('Fix it')).toBe(true);
    expect(userText(implementerPrompts[0]!)).not.toContain('delegation_result_');
  });

  it('runs onDelegationStart on the expanded prompt and lets modifiedPrompt override it', async () => {
    const seenPrompts: string[] = [];
    const { supervisor, implementerPrompts } = buildAgents([
      { toolName: 'agent-explorer', input: { prompt: 'Find the bug' } },
      { toolName: 'agent-implementer', input: { prompt: 'Fix it', contextFromRefs: ['explorer-1'] } },
    ]);
    await supervisor.generate('go', {
      maxSteps: 4,
      delegation: {
        enableResultReferences: true,
        onDelegationStart: ctx => {
          seenPrompts.push(ctx.prompt);
          if (ctx.primitiveId === 'implementer') {
            return { proceed: true, modifiedPrompt: `${ctx.prompt}\nBe careful.` };
          }
        },
      },
    });
    expect(seenPrompts[1]).toContain(EXPLORER_FINDING);
    expect(userText(implementerPrompts[0]!)).toContain(EXPLORER_FINDING);
    expect(userText(implementerPrompts[0]!).endsWith('Be careful.')).toBe(true);
  });

  it('stores the hook-replaced resultText under the ref', async () => {
    const { supervisor, supervisorPrompts, implementerPrompts } = buildAgents([
      { toolName: 'agent-explorer', input: { prompt: 'Find the bug' } },
      { toolName: 'agent-implementer', input: { prompt: 'Fix it', contextFromRefs: ['explorer-1'] } },
    ]);
    await supervisor.generate('go', {
      maxSteps: 4,
      delegation: {
        enableResultReferences: true,
        onDelegationComplete: ctx => (ctx.primitiveId === 'explorer' ? { resultText: 'REPLACED' } : undefined),
      },
    });
    expect(toolResultTexts(supervisorPrompts[1]!)[0]).toBe('REPLACED\n\n[ref: explorer-1]');
    const implementerPrompt = userText(implementerPrompts[0]!);
    expect(implementerPrompt).toContain('REPLACED');
    expect(implementerPrompt).not.toContain(EXPLORER_FINDING);
  });

  it('does not mint a ref for an empty result', async () => {
    const { supervisor, supervisorPrompts } = buildAgents(
      [{ toolName: 'agent-explorer', input: { prompt: 'Find the bug' } }],
      { explorerReply: '' },
    );
    await supervisor.generate('go', { maxSteps: 3, delegation: { enableResultReferences: true } });
    expect(toolResultTexts(supervisorPrompts[1]!)[0]).not.toContain('[ref:');
  });

  it('exposes ref on the full result object when includeSubAgentToolResultsInModelContext is on', async () => {
    const { supervisor, supervisorPrompts } = buildAgents([
      { toolName: 'agent-explorer', input: { prompt: 'Find the bug' } },
    ]);
    await supervisor.generate('go', {
      maxSteps: 3,
      delegation: { enableResultReferences: true, includeSubAgentToolResultsInModelContext: true },
    });
    const raw = toolResultTexts(supervisorPrompts[1]!)[0]!;
    expect(JSON.parse(raw)).toMatchObject({ text: EXPLORER_FINDING, ref: 'explorer-1' });
  });

  it('keeps the flag-off schema intact after a flag-on run on the same agent', async () => {
    const { supervisor } = buildAgents([{ toolName: 'agent-explorer', input: { prompt: 'Find the bug' } }]);
    await supervisor.generate('go', { maxSteps: 3, delegation: { enableResultReferences: true } });
    const tools = await supervisor.getToolsForExecution({});
    expect(JSON.stringify(tools['agent-explorer']!.parameters)).not.toContain('contextFromRefs');
  });
});
