/**
 * AIMock Scenario: options a durable run can't carry
 *
 * A durable run's steps can run in a process that didn't start it. So `stream()`, `generate()` and
 * `resume()` on a durable engine reject an option that changes how the run executes and can't be
 * serialized, before the model is called. The same options set in the Agent's `defaultOptions` work.
 * A callback that only reports keeps firing in the calling process and warns once per agent.
 * Plain runs take every option as before.
 */

import { stepCountIs } from '@internal/ai-sdk-v5';
import { expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { CONTROLLER_RUN_BINDING_KEY } from '../../../../agent-controller/worker-run-binding';
import { noopLogger } from '../../../../logger/noop-logger';
import { RequestContext } from '../../../../request-context';
import { createTool } from '../../../../tools';
import {
  createSharedAgent,
  describeForAllEngines,
  isDurableEngineVariant,
  useLoopScenarioAimock,
} from '../aimock-scenario';

const REPLY = 'Hello there.';
const noop = () => undefined;

function passingScorer(id: string) {
  return { id, name: id, run: vi.fn(async () => ({ score: 1, reason: 'Done.' })) } as any;
}

const rejectedOptions: [label: string, options: Record<string, unknown>][] = [
  ['stopWhen', { stopWhen: stepCountIs(3) }],
  ['prepareStep', { prepareStep: noop }],
  ['requireToolApproval', { requireToolApproval: () => false }],
  ['onIterationComplete', { onIterationComplete: noop }],
  ['hooks.beforeToolCall', { hooks: { beforeToolCall: noop } }],
  ['delegation.onDelegationStart', { delegation: { onDelegationStart: noop } }],
  ['transform.transformToolPayload', { transform: { transformToolPayload: noop } }],
  ['toolPayloadProjection.projectToolPayload', { toolPayloadProjection: { projectToolPayload: noop } }],
  ['inputProcessors', { inputProcessors: [{ id: 'call-input', processInput: ({ messages }: any) => messages }] }],
  [
    'outputProcessors',
    { outputProcessors: [{ id: 'call-output', processOutputResult: ({ messages }: any) => messages }] },
  ],
  ['errorProcessors', { errorProcessors: [{ id: 'call-error', processAPIError: async () => ({ retry: false }) }] }],
  ['mcp', { mcp: { extra: {}, elicitation: { sendRequest: async () => ({ action: 'decline' }) } } }],
  ['isTaskComplete.scorers', { isTaskComplete: { scorers: [passingScorer('call-scorer')] } }],
  ['isTaskComplete.onComplete', { isTaskComplete: { onComplete: noop } }],
];

const UNCARRIED_WARNING = 'fires only in this process';

/** A durable agent's stream() wraps the output it returns. */
const outputOf = (result: any) => result.output ?? result;
const textOf = async (result: Promise<any>) => outputOf(await result).text;

/** The request context of a run an AgentController started, as a tool in that run passes it on to another agent. */
function controllerRunContext(agentId: string) {
  const requestContext = new RequestContext();
  requestContext.setRaw(CONTROLLER_RUN_BINDING_KEY, {
    controllerId: 'controller',
    agentId,
    sessionId: 'session',
    ownerId: 'owner',
    resourceId: 'resource',
    threadId: 'thread',
    modeId: 'default',
  });
  return requestContext;
}

describeForAllEngines('AIMock loop scenario: options a durable run cannot carry', engine => {
  const getMock = useLoopScenarioAimock();
  const isDurable = isDurableEngineVariant(engine);

  function replyWithText() {
    getMock().on({ endpoint: 'chat' }, { content: REPLY });
  }

  /**
   * Warnings about report callbacks, from the agent's logger or the `noopLogger` the harness's Mastra
   * logs to. The spies don't forward, so a warning a logger hands on to `noopLogger` counts once.
   */
  function spyOnUncarriedWarnings(agent: any) {
    const loggers = new Set([agent.__getLogger?.(), noopLogger].filter(Boolean));
    const spies = [...loggers].map(logger => vi.spyOn(logger, 'warn').mockImplementation(() => {}));
    return {
      messages: () =>
        spies
          .flatMap(spy => spy.mock.calls.map(([message]) => String(message)))
          .filter(message => message.includes(UNCARRIED_WARNING)),
      restore: () => spies.forEach(spy => spy.mockRestore()),
    };
  }

  it.each(rejectedOptions)(
    isDurable ? 'rejects %s passed to stream() before calling the model' : 'runs with %s passed to stream()',
    async (label, options) => {
      replyWithText();
      const { agent } = await createSharedAgent(getMock(), { engine });

      if (isDurable) {
        await expect(Promise.resolve().then(() => agent.stream('Hi', options as any))).rejects.toMatchObject({
          id: 'AGENT_DURABLE_UNCARRIED_OPTIONS',
          message: expect.stringContaining(`stream() can't take ${label}.`),
        });
        expect(getMock().getRequests()).toHaveLength(0);
      } else {
        expect(await textOf(agent.stream('Hi', options as any))).toBe(REPLY);
      }
    },
  );

  it(
    isDurable
      ? 'rejects a getter passed to stream() without reading it, before calling the model'
      : 'runs with a getter passed to stream()',
    async () => {
      replyWithText();
      const { agent } = await createSharedAgent(getMock(), { engine });
      const read = vi.fn(() => noop);
      const transform = {
        get transformToolPayload() {
          return read();
        },
      };

      if (isDurable) {
        await expect(Promise.resolve().then(() => agent.stream('Hi', { transform } as any))).rejects.toThrow(
          "stream() can't take transform.transformToolPayload.",
        );
        expect(read).not.toHaveBeenCalled();
        expect(getMock().getRequests()).toHaveLength(0);
      } else {
        expect(await textOf(agent.stream('Hi', { transform } as any))).toBe(REPLY);
      }
    },
  );

  it(isDurable ? 'rejects stopWhen passed to generate()' : 'runs with stopWhen passed to generate()', async () => {
    replyWithText();
    const { agent } = await createSharedAgent(getMock(), { engine });

    if (isDurable) {
      await expect(
        Promise.resolve().then(() => agent.generate('Hi', { stopWhen: stepCountIs(3) })),
      ).rejects.toMatchObject({
        id: 'AGENT_DURABLE_UNCARRIED_OPTIONS',
        message: expect.stringContaining("generate() can't take stopWhen."),
      });
      expect(getMock().getRequests()).toHaveLength(0);
    } else {
      expect((await agent.generate('Hi', { stopWhen: stepCountIs(3) })).text).toBe(REPLY);
    }
  });

  it('names every rejected option in one error', async () => {
    replyWithText();
    const { agent } = await createSharedAgent(getMock(), { engine });
    const options = { stopWhen: stepCountIs(3), hooks: { beforeToolCall: noop, afterToolCall: noop } };

    if (isDurable) {
      await expect(Promise.resolve().then(() => agent.stream('Hi', options))).rejects.toThrow(
        "stream() can't take stopWhen, hooks.beforeToolCall, hooks.afterToolCall.",
      );
    } else {
      expect(await textOf(agent.stream('Hi', options))).toBe(REPLY);
    }
  });

  it('takes the serializable values of the same options on every engine', async () => {
    replyWithText();
    const { agent } = await createSharedAgent(getMock(), { engine });
    const warnings = spyOnUncarriedWarnings(agent);

    try {
      const text = await textOf(
        agent.stream('Hi', {
          maxSteps: 3,
          requireToolApproval: true,
          inputProcessors: [],
          outputProcessors: [],
          errorProcessors: [],
          delegation: { includeSubAgentToolResultsInModelContext: true },
          hooks: JSON.parse('{"beforeToolCall":null}'),
        }),
      );
      expect(text).toBe(REPLY);
      expect(warnings.messages()).toEqual([]);
    } finally {
      warnings.restore();
    }
  });

  it("takes the options the Agent's defaultOptions set, and rejects only what the call adds", async () => {
    replyWithText();
    const beforeToolCall = vi.fn();
    const prepareStep = vi.fn();
    const { agent } = await createSharedAgent(getMock(), {
      engine,
      defaultOptions: {
        stopWhen: stepCountIs(3),
        prepareStep,
        hooks: { beforeToolCall },
        delegation: { onDelegationStart: noop },
      },
    });

    expect(await textOf(agent.stream('Hi'))).toBe(REPLY);
    expect(await textOf(agent.stream('Hi', { maxSteps: 3 }))).toBe(REPLY);
    expect(prepareStep).toHaveBeenCalledTimes(2);

    const adding = { hooks: { afterToolCall: noop } };
    if (isDurable) {
      await expect(Promise.resolve().then(() => agent.stream('Hi', adding))).rejects.toThrow(
        "stream() can't take hooks.afterToolCall.",
      );
    } else {
      expect(await textOf(agent.stream('Hi', adding))).toBe(REPLY);
    }
  });

  it.each([
    ['a method', { transformToolPayload: noop }],
    [
      'a getter',
      {
        get transformToolPayload() {
          return noop;
        },
      },
    ],
  ])(
    "takes a call's serializable isTaskComplete and transform settings over the Agent's defaultOptions, with the callback as %s",
    async (_form, transform) => {
      replyWithText();
      const scorer = passingScorer('default-scorer');
      const onComplete = vi.fn();
      const { agent } = await createSharedAgent(getMock(), {
        engine,
        defaultOptions: {
          isTaskComplete: { scorers: [scorer], onComplete },
          transform,
        },
      });

      const text = await textOf(
        agent.stream('Hi', { isTaskComplete: { strategy: 'any' }, transform: { targets: ['transcript'] } }),
      );
      expect(text).toBe(REPLY);
      expect(scorer.run).toHaveBeenCalledTimes(1);
      expect(onComplete).toHaveBeenCalledTimes(1);
    },
  );

  it("takes the MCP context the Agent's defaultOptions set, passed again to stream()", async () => {
    replyWithText();
    const mcp = { extra: {}, elicitation: { sendRequest: async () => ({ action: 'decline' }) } };
    const { agent } = await createSharedAgent(getMock(), { engine, defaultOptions: { mcp } as any });

    expect(await textOf(agent.stream('Hi', { mcp } as any))).toBe(REPLY);
  });

  it(
    isDurable
      ? 'rejects hooks passed to resume() and leaves the run resumable'
      : 'resumes with hooks passed to resume()',
    async () => {
      const askUser = createTool({
        id: 'ask_user',
        description: 'Ask the user a question',
        inputSchema: z.object({ question: z.string() }),
        suspendSchema: z.object({ question: z.string() }),
        resumeSchema: z.object({ answer: z.string() }),
        execute: async ({ question }, context) => {
          if (!context?.agent?.resumeData) return await context?.agent?.suspend({ question });
          return { answer: context.agent.resumeData.answer };
        },
      });
      const llm = getMock();
      llm.on(
        { endpoint: 'chat', sequenceIndex: 0 },
        { toolCalls: [{ id: 'call_ask', name: 'ask_user', arguments: { question: 'Ready?' } }] },
      );
      llm.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: REPLY });
      const { agent } = await createSharedAgent(llm, { engine, tools: { ask_user: askUser } });

      const output = await agent.stream('Ask me.', { maxSteps: 3 });
      for await (const chunk of outputOf(output).fullStream) {
        if (chunk.type === 'tool-call-suspended') break;
      }
      const resumeOptions = { runId: output.runId, maxSteps: 3 };
      const hooks = { beforeToolCall: noop };

      if (isDurable) {
        await expect(
          Promise.resolve().then(() => agent.resumeStream({ answer: 'yes' }, { ...resumeOptions, hooks })),
        ).rejects.toThrow("resume() can't take hooks.beforeToolCall.");
        expect(llm.getRequests()).toHaveLength(1);
      }
      const resumed = await agent.resumeStream(
        { answer: 'yes' },
        { ...resumeOptions, ...(isDurable ? {} : { hooks }) },
      );
      expect(await outputOf(resumed).text).toBe(REPLY);
      expect(llm.getRequests()).toHaveLength(2);
    },
  );

  it("resumes with untilIdle on the Agent's defaultOptions", async () => {
    const askUser = createTool({
      id: 'ask_user',
      description: 'Ask the user a question',
      inputSchema: z.object({ question: z.string() }),
      suspendSchema: z.object({ question: z.string() }),
      resumeSchema: z.object({ answer: z.string() }),
      execute: async ({ question }, context) => {
        if (!context?.agent?.resumeData) return await context?.agent?.suspend({ question });
        return { answer: context.agent.resumeData.answer };
      },
    });
    const llm = getMock();
    llm.on(
      { endpoint: 'chat', sequenceIndex: 0 },
      { toolCalls: [{ id: 'call_ask', name: 'ask_user', arguments: { question: 'Ready?' } }] },
    );
    llm.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: REPLY });
    const prepareStep = vi.fn();
    const { agent } = await createSharedAgent(llm, {
      engine,
      tools: { ask_user: askUser },
      defaultOptions: { stopWhen: stepCountIs(3), prepareStep },
    });

    const output = await agent.stream('Ask me.');
    for await (const chunk of outputOf(output).fullStream) {
      if (chunk.type === 'tool-call-suspended') break;
    }
    const resumed = await agent.resumeStream({ answer: 'yes' }, { runId: output.runId, untilIdle: true });

    expect(await outputOf(resumed).text).toBe(REPLY);
    expect(llm.getRequests()).toHaveLength(2);
    expect(prepareStep).toHaveBeenCalledTimes(2);
  });

  it(
    isDurable
      ? 'warns once per agent about report callbacks passed to the call, and still fires them'
      : 'fires report callbacks passed to the call without warning',
    async () => {
      replyWithText();
      const { agent } = await createSharedAgent(getMock(), { engine });
      const warnings = spyOnUncarriedWarnings(agent);
      const onStepFinish = vi.fn();
      const onFinish = vi.fn();

      try {
        for (let call = 0; call < 2; call++) {
          expect(await textOf(agent.stream('Hi', { maxSteps: 3, onStepFinish, onFinish }))).toBe(REPLY);
        }
        await vi.waitFor(() => expect(onFinish).toHaveBeenCalledTimes(2));
        expect(onStepFinish).toHaveBeenCalledTimes(2);

        if (isDurable) {
          expect(warnings.messages()).toEqual([
            expect.stringMatching(
              /onStepFinish passed to stream\(\) fires only in this process.*runHooks\.onStepFinish/,
            ),
            expect.stringMatching(/onFinish passed to stream\(\) fires only in this process.*runHooks\.onFinish/),
          ]);
        } else {
          expect(warnings.messages()).toEqual([]);
        }
      } finally {
        warnings.restore();
      }
    },
  );

  // A worker rebuilds only the approval policy the AgentController builds for its own run.
  it(
    isDurable
      ? "rejects a requireToolApproval function passed to stream() with an AgentController run's request context"
      : "runs with a requireToolApproval function passed to stream() with an AgentController run's request context",
    async () => {
      replyWithText();
      const { agent } = await createSharedAgent(getMock(), { engine });
      const options = { requireToolApproval: () => false, requestContext: controllerRunContext(agent.id) };

      if (isDurable) {
        await expect(Promise.resolve().then(() => agent.stream('Hi', options))).rejects.toMatchObject({
          id: 'AGENT_DURABLE_UNCARRIED_OPTIONS',
          message: expect.stringContaining("stream() can't take requireToolApproval."),
        });
        expect(getMock().getRequests()).toHaveLength(0);
      } else {
        expect(await textOf(agent.stream('Hi', options))).toBe(REPLY);
      }
    },
  );

  // The AgentController's own onStepFinish doesn't warn, but one the caller passes still stops with its process.
  it(
    isDurable
      ? "warns about an onStepFinish passed to stream() with an AgentController run's request context"
      : "doesn't warn about an onStepFinish passed to stream() with an AgentController run's request context",
    async () => {
      replyWithText();
      const { agent } = await createSharedAgent(getMock(), { engine });
      const warnings = spyOnUncarriedWarnings(agent);

      try {
        const output = await agent.stream('Hi', {
          onStepFinish: vi.fn(),
          requestContext: controllerRunContext(agent.id),
        });
        // No AgentController is registered here, and an evented worker checks the binding against one, so the run
        // itself fails on those engines. The options are checked before the run starts.
        await outputOf(output).text.catch(() => undefined);

        expect(warnings.messages()).toEqual(
          isDurable ? [expect.stringContaining('onStepFinish passed to stream() fires only in this process')] : [],
        );
      } finally {
        warnings.restore();
      }
    },
  );
});
