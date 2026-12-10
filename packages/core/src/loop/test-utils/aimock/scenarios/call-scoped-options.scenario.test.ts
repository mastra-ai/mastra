/**
 * AIMock Scenario: functions passed to a durable run's call
 *
 * A durable run can continue on a process other than the one that started it, but functions and
 * instances passed to `stream()`/`generate()` exist only in the starting process. Durable engines
 * say so, once per agent and option, and `durable.callScopedOptions` can turn that into an error
 * or switch it off. Values that come from the Agent's `defaultOptions` are not the call's own:
 * only the reporting callbacks among them, which the starting process's stream calls, are flagged.
 */

import { createOpenAI } from '@ai-sdk/openai-v5';
import { stepCountIs } from '@internal/ai-sdk-v5';
import { describe, expect, it, vi } from 'vitest';
import type { AgentConfig } from '../../../../agent';
import { Agent } from '../../../../agent/agent';
import type { AgentExecutionOptions } from '../../../../agent/agent.types';
import { createDurableAgent } from '../../../../agent/durable';
import { ConsoleLogger } from '../../../../logger';
import { noopLogger } from '../../../../logger/noop-logger';
import { Mastra } from '../../../../mastra';
import { InMemoryStore } from '../../../../storage/mock';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';
import { isDurableEngineVariant } from '../types';

const REPLY = 'Call options reply.';

/** Spies on warnings from the scenario's Mastra, which logs nothing, and from an engine host's, which logs to the console. */
function spyOnWarnings() {
  const spies = [vi.spyOn(noopLogger, 'warn'), vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => {})];
  return {
    matching: (text: string) =>
      spies
        .flatMap(spy => spy.mock.calls)
        .map(([message]) => String(message))
        .filter(message => message.includes(text)),
    restore: () => spies.forEach(spy => spy.mockRestore()),
  };
}

async function run(agent: any, method: 'stream' | 'generate', options: AgentExecutionOptions) {
  if (method === 'generate') return (await agent.generate('Hello.', options)).text;
  const result = await agent.stream('Hello.', options);
  const output = result.output ?? result;
  const text = await output.text;
  result.cleanup?.();
  return text;
}

describeForAllEngines('AIMock loop scenario: functions passed to a durable call', engine => {
  const getMock = useLoopScenarioAimock();
  const durable = isDurableEngineVariant(engine);

  it.each(['stream', 'generate'] as const)(
    `a per-call onFinish %s ${durable ? 'warns once' : 'stays silent'} and still fires`,
    async method => {
      const llm = getMock();
      llm.on({ endpoint: 'chat' }, { content: REPLY });
      const { agent } = await createSharedAgent(llm, { engine });
      const onFinish = vi.fn();
      const warn = spyOnWarnings();
      try {
        expect(await run(agent, method, { onFinish })).toBe(REPLY);
        expect(await run(agent, method, { onFinish })).toBe(REPLY);

        await vi.waitFor(() => expect(onFinish).toHaveBeenCalledTimes(2));
        expect(warn.matching(`onFinish passed to ${method}()`)).toEqual(
          durable
            ? [
                expect.stringContaining(
                  `onFinish passed to ${method}() runs only in the process that started the run. ` +
                    'On durable engines the run continues if that process stops, and onFinish stops being called. ' +
                    'Use runHooks.onFinish on the Agent or Mastra',
                ),
              ]
            : [],
        );
      } finally {
        warn.restore();
      }
    },
  );

  it('flags function defaults only for callbacks that report, never as passed to the call', async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: REPLY });
    const defaultOnFinish = vi.fn();
    // Each call builds new functions, so a fresh resolution of these defaults never matches the run's.
    const defaultOptions: AgentConfig['defaultOptions'] = () => ({
      stopWhen: stepCountIs(3),
      onFinish: defaultOnFinish,
    });
    const { agent } = await createSharedAgent(llm, { engine, defaultOptions });
    const warn = spyOnWarnings();
    try {
      expect(await run(agent, 'stream', {})).toBe(REPLY);

      await vi.waitFor(() => expect(defaultOnFinish).toHaveBeenCalledTimes(1));
      expect(warn.matching('passed to stream()')).toEqual([]);
      expect(warn.matching('onFinish in defaultOptions')).toHaveLength(durable ? 1 : 0);
    } finally {
      warn.restore();
    }
  });
});

describe('durable.callScopedOptions', () => {
  const getMock = useLoopScenarioAimock();

  function build(
    llm: ReturnType<typeof getMock>,
    {
      agentPolicy,
      mastraPolicy,
      wrap,
      defaultOptions,
    }: {
      agentPolicy?: 'warn' | 'throw' | 'off';
      mastraPolicy?: 'warn' | 'throw' | 'off';
      wrap?: 'off';
      defaultOptions?: AgentConfig['defaultOptions'];
    },
  ) {
    const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${llm.url}/v1` });
    const inner = new Agent({
      id: 'call-options',
      name: 'Call options',
      instructions: 'Reply briefly.',
      model: openai('gpt-4o'),
      ...(defaultOptions ? { defaultOptions } : {}),
      ...(wrap ? {} : { durable: { executionEngine: 'default' as const, callScopedOptions: agentPolicy } }),
    });
    const agent = wrap ? createDurableAgent({ agent: inner, callScopedOptions: wrap }) : inner;
    const mastra = new Mastra({
      agents: { agent },
      storage: new InMemoryStore(),
      logger: false,
      ...(mastraPolicy ? { durable: { callScopedOptions: mastraPolicy } } : {}),
    });
    return { agent: mastra.getAgent('agent'), mastra };
  }

  it.each([
    ['the Agent', { agentPolicy: 'throw' as const }],
    ['Mastra', { mastraPolicy: 'throw' as const }],
  ])("rejects a call with functions before the model runs when %s sets 'throw'", async (_, policies) => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: REPLY });
    const { agent, mastra } = build(llm, policies);
    try {
      await expect(agent.stream('Hello.', { onFinish: vi.fn(), stopWhen: stepCountIs(2) })).rejects.toMatchObject({
        id: 'AGENT_CALL_SCOPED_OPTIONS',
        details: { agentId: 'call-options', options: 'stopWhen, onFinish' },
      });
      expect(llm.getRequests()).toHaveLength(0);
    } finally {
      await mastra.shutdown();
    }
  });

  it("flags the methods of a class instance passed to the call under 'throw', without running its getters", async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: REPLY });
    const { agent, mastra } = build(llm, { agentPolicy: 'throw' });
    class Redactor {
      get secret(): string {
        throw new Error('getter ran');
      }
      transformToolPayload() {
        return undefined;
      }
    }
    try {
      await expect(
        agent.stream('Hello.', { transform: new Redactor() } as AgentExecutionOptions),
      ).rejects.toMatchObject({
        id: 'AGENT_CALL_SCOPED_OPTIONS',
        details: { options: 'transform.transformToolPayload' },
      });
    } finally {
      await mastra.shutdown();
    }
  });

  it("flags a call's instance of the class the Agent's default is an instance of under 'throw'", async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: REPLY });
    class Redactor {
      transformToolPayload() {
        return undefined;
      }
    }
    const { agent, mastra } = build(llm, {
      agentPolicy: 'throw',
      defaultOptions: { transform: new Redactor() } as AgentConfig['defaultOptions'],
    });
    try {
      await expect(
        agent.stream('Hello.', { transform: new Redactor() } as AgentExecutionOptions),
      ).rejects.toMatchObject({
        id: 'AGENT_CALL_SCOPED_OPTIONS',
        details: { options: 'transform.transformToolPayload' },
      });
      expect(llm.getRequests()).toHaveLength(0);
      expect(await run(agent, 'stream', {})).toBe(REPLY);
    } finally {
      await mastra.shutdown();
    }
  });

  it("keeps createDurableAgent's 'off' on a fork of the agent", async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: REPLY });
    const { agent, mastra } = build(llm, { wrap: 'off', mastraPolicy: 'throw' });
    try {
      expect(await run(agent.__fork(), 'stream', { onFinish: vi.fn() })).toBe(REPLY);
    } finally {
      await mastra.shutdown();
    }
  });

  it("runs a call whose only functions are the Agent's deciding defaults under 'throw'", async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: REPLY });
    const { agent, mastra } = build(llm, { agentPolicy: 'throw', defaultOptions: { stopWhen: stepCountIs(2) } });
    try {
      expect(await run(agent, 'stream', {})).toBe(REPLY);
    } finally {
      await mastra.shutdown();
    }
  });

  it.each([
    ["the Agent's 'warn' over Mastra's 'throw'", { agentPolicy: 'warn' as const, mastraPolicy: 'throw' as const }, 1],
    ["the Agent's 'off'", { agentPolicy: 'off' as const }, 0],
    ["createDurableAgent's 'off'", { wrap: 'off' as const, mastraPolicy: 'throw' as const }, 0],
  ])('applies %s', async (_, policies, expected) => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: REPLY });
    const { agent, mastra } = build(llm, policies);
    const warn = spyOnWarnings();
    try {
      expect(await run(agent, 'stream', { onFinish: vi.fn() })).toBe(REPLY);
      expect(warn.matching('onFinish passed to stream()')).toHaveLength(expected);
    } finally {
      warn.restore();
      await mastra.shutdown();
    }
  });
});
