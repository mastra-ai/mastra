/**
 * Experiments on an agent controller (Mastra Code's harness): each item runs as a
 * message in a new controller session, so an agent that reads the live controller
 * context works. Called directly, such an agent crashed with `getState is not a function` (#23245).
 */
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { Agent } from '../../../agent';
import type { MastraDBMessage } from '../../../agent/message-list';
import { AgentController } from '../../../agent-controller';
import type { AgentControllerRequestContext } from '../../../agent-controller';
import { createMockWorkspace } from '../../../agent-controller/test-utils';
import { createScorer } from '../../../evals/base';
import type { ScorerRunInputForAgent } from '../../../evals/types';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage/mock';
import { createTool } from '../../../tools';
import { AGENT_CONTROLLER_UNSUPPORTED } from '../executor';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function streamModel(parts: unknown[]) {
  return new MockLanguageModelV2({
    doStream: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'r', modelId: 'mock', timestamp: new Date(0) },
        ...parts,
      ] as any),
    }),
  });
}

/** Like Mastra Code's code-agent: instructions and model come from the live controller context. */
function codeAgent(model: MockLanguageModelV2, seenModelIds: string[], tools = {}) {
  const controllerContext = (requestContext: { get: (key: string) => unknown }) =>
    requestContext.get('controller') as AgentControllerRequestContext<{}>;
  return new Agent({
    id: 'code-agent',
    name: 'code-agent',
    instructions: ({ requestContext }) =>
      `You write code. State: ${JSON.stringify(controllerContext(requestContext).getState())}`,
    model: ({ requestContext }) => {
      seenModelIds.push(controllerContext(requestContext).session.modelId);
      return model;
    },
    tools,
  });
}

async function setup(
  agent: Agent,
  workspace: ConstructorParameters<typeof AgentController>[0]['workspace'] = createMockWorkspace(),
  fga?: unknown,
) {
  const storage = new InMemoryStore();
  const controller = new AgentController({
    id: 'code-controller',
    workspace,
    memory: new MockMemory({ storage }),
    modes: [{ id: 'build', name: 'Build', default: true, defaultModelId: 'openai/gpt-6.2-sol', agent }],
  });
  const mastra = new Mastra({
    logger: false,
    storage,
    agentControllers: { code: controller },
    server: fga ? ({ fga } as any) : undefined,
  });
  const sessionIds: string[] = [];
  controller.onSessionCreated(session => {
    sessionIds.push(session.identity.getId());
  });
  const dataset = await mastra.datasets.create({ name: 'code tasks' });
  await dataset.addItem({ input: 'Fix the failing test' });
  return { mastra, controller, dataset, sessionIds };
}

describe('agent-controller experiment target', () => {
  it('answers each item in its own controller session on the chosen model (#23245)', async () => {
    const seenModelIds: string[] = [];
    const model = streamModel([
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'Fixed it.' },
      { type: 'text-end', id: 't' },
      { type: 'finish', finishReason: 'stop', usage },
    ]);
    const { mastra, controller, dataset, sessionIds } = await setup(codeAgent(model, seenModelIds));
    let scored: { input: ScorerRunInputForAgent; output: MastraDBMessage[] } | undefined;
    const scorer = createScorer({
      id: 'answer',
      description: 'Records what the scorer sees',
      type: 'agent',
    }).generateScore(({ run }) => {
      scored = { input: run.input!, output: run.output };
      return 1;
    });

    const summary = await dataset.startExperiment({
      targetType: 'agent-controller',
      targetId: 'code',
      agentModel: 'anthropic/claude-sonnet-5-5',
      scorers: [scorer],
    });

    expect(summary.results[0]!.error).toBeNull();
    expect(summary.results[0]!.output).toEqual({ text: 'Fixed it.' });
    expect([...new Set(seenModelIds)]).toEqual(['anthropic/claude-sonnet-5-5']);

    // Scorers see the stored conversation, like they do for an agent target.
    expect(JSON.stringify(scored!.input.inputMessages)).toContain('Fix the failing test');
    expect(scored!.output.map(message => message.role)).toEqual(['assistant']);
    expect(JSON.stringify(scored!.output)).toContain('Fixed it.');
    const scores = await (await mastra.getStorage()!.getStore('scores'))!.listScoresByRunId({
      runId: summary.experimentId,
      pagination: { page: 0, perPage: 10 },
    });
    expect(scores.scores.map(score => score.score)).toEqual([1]);

    // The item's session is torn down once the item finishes.
    expect(sessionIds).toHaveLength(1);
    expect(await controller.getSession(sessionIds[0]!)).toBeUndefined();
  });

  it('refuses a multi-turn item, which only agent targets can replay for now', async () => {
    const model = streamModel([
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'Fixed it.' },
      { type: 'text-end', id: 't' },
      { type: 'finish', finishReason: 'stop', usage },
    ]);
    const { dataset } = await setup(codeAgent(model, []));
    const turns = { version: 1, turns: [{ input: 'Fix the bug' }, { input: 'Now update the docs' }] };
    await dataset.addItem({ input: turns });

    const summary = await dataset.startExperiment({ targetType: 'agent-controller', targetId: 'code', scorers: [] });

    const refused = summary.results.find(result => JSON.stringify(result.input) === JSON.stringify(turns));
    expect(refused?.error).toMatchObject({ code: AGENT_CONTROLLER_UNSUPPORTED });
    expect(refused?.error?.message).toMatch(/multi-turn/i);
    // Only the plain item from setup reached the model.
    expect(model.doStreamCalls).toHaveLength(1);
  });

  it('fails the item when a tool needs approval nobody can give', async () => {
    const executed: string[] = [];
    const runShell = createTool({
      id: 'run_shell',
      description: 'Run a shell command',
      inputSchema: z.object({ command: z.string() }),
      execute: async ({ command }) => {
        executed.push(command);
        return { ok: true };
      },
    });
    const model = streamModel([
      { type: 'tool-call', toolCallId: 'call-1', toolName: 'run_shell', input: '{"command":"rm -rf build"}' },
      { type: 'finish', finishReason: 'tool-calls', usage },
    ]);
    const { dataset, controller, sessionIds } = await setup(codeAgent(model, [], { run_shell: runShell }));

    const summary = await dataset.startExperiment({
      targetType: 'agent-controller',
      targetId: 'code',
      itemTimeout: 10_000,
    });

    expect(summary.results[0]!.error?.message).toBe(`Tool "run_shell" needs approval, which an experiment can't give`);
    expect(executed).toEqual([]);
    expect(await controller.getSession(sessionIds[0]!)).toBeUndefined();
  });

  it("fails the item when agentModel can't reach an agent with a fixed model", async () => {
    const model = streamModel([
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'Fixed it.' },
      { type: 'text-end', id: 't' },
      { type: 'finish', finishReason: 'stop', usage },
    ]);
    const fixedAgent = new Agent({ id: 'fixed-agent', name: 'fixed-agent', instructions: 'You write code.', model });
    const { dataset, controller, sessionIds } = await setup(fixedAgent);

    const withModel = await dataset.startExperiment({
      targetType: 'agent-controller',
      targetId: 'code',
      agentModel: 'anthropic/claude-sonnet-5-5',
    });

    // The fixed model must not answer while the experiment records Sonnet.
    expect(withModel.results[0]!.error?.message).toContain("agentModel can't change this controller's agent");
    expect(model.doStreamCalls).toHaveLength(0);
    expect(await controller.getSession(sessionIds[0]!)).toBeUndefined();

    const withoutModel = await dataset.startExperiment({ targetType: 'agent-controller', targetId: 'code' });
    expect(withoutModel.results[0]!.error).toBeNull();
    expect(withoutModel.results[0]!.output).toEqual({ text: 'Fixed it.' });
  });

  it('applies agentModel to a fallback list only when every enabled entry reads the session model', async () => {
    const answer = () =>
      streamModel([
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: 'Fixed it.' },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: 'stop', usage },
      ]);
    const run = async (entries: (seenModelIds: string[], fixedModel: MockLanguageModelV2) => any[]) => {
      const seenModelIds: string[] = [];
      const fixedModel = answer();
      const agent = new Agent({
        id: 'fallback-agent',
        name: 'fallback-agent',
        instructions: 'You write code.',
        model: entries(seenModelIds, fixedModel),
      });
      const { dataset } = await setup(agent);
      const summary = await dataset.startExperiment({
        targetType: 'agent-controller',
        targetId: 'code',
        agentModel: 'anthropic/claude-sonnet-5-5',
      });
      return { result: summary.results[0]!, fixedCalls: fixedModel.doStreamCalls.length, seenModelIds };
    };
    const readsSession =
      (seenModelIds: string[], model = answer()) =>
      ({ requestContext }: { requestContext: RequestContext }) => {
        seenModelIds.push((requestContext.get('controller') as AgentControllerRequestContext<{}>).session.modelId);
        return model;
      };

    // A disabled entry that reads the session model must not let the fixed one answer.
    const disabledReader = await run((seen, fixed) => [
      { model: readsSession(seen), enabled: false },
      { model: fixed },
    ]);
    expect(disabledReader.result.error?.message).toContain("agentModel can't change this controller's agent");
    expect(disabledReader.fixedCalls).toBe(0);

    // A fixed fallback could answer when the first entry fails.
    const fixedFallback = await run((seen, fixed) => [{ model: readsSession(seen) }, { model: fixed }]);
    expect(fixedFallback.result.error?.message).toContain("agentModel can't change this controller's agent");

    const allReaders = await run((seen, fixed) => [{ model: readsSession(seen) }, { model: fixed, enabled: false }]);
    expect(allReaders.result.error).toBeNull();
    expect(allReaders.fixedCalls).toBe(0);
    expect([...new Set(allReaders.seenModelIds)]).toEqual(['anthropic/claude-sonnet-5-5']);
  });

  it("doesn't retry items that can never pass", async () => {
    const executed: string[] = [];
    const runShell = createTool({
      id: 'run_shell',
      description: 'Run a shell command',
      inputSchema: z.object({ command: z.string() }),
      execute: async ({ command }) => {
        executed.push(command);
        return { ok: true };
      },
    });
    const model = streamModel([
      { type: 'tool-call', toolCallId: 'call-1', toolName: 'run_shell', input: '{"command":"rm -rf build"}' },
      { type: 'finish', finishReason: 'tool-calls', usage },
    ]);
    const { dataset, sessionIds } = await setup(codeAgent(model, [], { run_shell: runShell }));
    await dataset.addItem({
      input: 'Clean the build',
      toolMocks: [{ toolName: 'run_shell', args: { command: 'rm -rf build' }, output: { ok: true } }],
    });

    const summary = await dataset.startExperiment({
      targetType: 'agent-controller',
      targetId: 'code',
      itemTimeout: 10_000,
      maxRetries: 2,
    });

    const blocked = summary.results.find(result => result.input === 'Fix the failing test')!;
    const mocked = summary.results.find(result => result.input === 'Clean the build')!;
    expect(blocked.error?.message).toContain('needs approval');
    expect(mocked.error?.message).toContain("can't use toolMocks");
    expect([blocked.retryCount, mocked.retryCount]).toEqual([0, 0]);
    // One session and one model call for the blocked item, none for the refused one.
    expect(model.doStreamCalls).toHaveLength(1);
    expect(sessionIds).toHaveLength(1);
    expect(executed).toEqual([]);
  });

  it('refuses tool mocks and a deny policy, which a live session cannot honor', async () => {
    const model = streamModel([{ type: 'finish', finishReason: 'stop', usage }]);
    const { dataset, sessionIds } = await setup(codeAgent(model, []));

    const denied = await dataset.startExperiment({
      targetType: 'agent-controller',
      targetId: 'code',
      unmockedToolPolicy: 'deny',
    });
    await dataset.addItem({
      input: 'Clean the build',
      toolMocks: [{ toolName: 'run_shell', args: { command: 'rm -rf build' }, output: { ok: true } }],
    });
    const mocked = await dataset.startExperiment({ targetType: 'agent-controller', targetId: 'code' });

    expect(denied.results[0]!.error?.message).toContain("can't use toolMocks or unmockedToolPolicy 'deny'");
    const mockedItem = mocked.results.find(result => result.input === 'Clean the build');
    expect(mockedItem!.error?.message).toContain("can't use toolMocks or unmockedToolPolicy 'deny'");
    expect(model.doStreamCalls).toHaveLength(1); // only the mock-free item in the second run
    expect(sessionIds).toHaveLength(1);
  });

  it("runs the session as the caller, not as a user or actor an item's stored context names", async () => {
    const model = streamModel([{ type: 'finish', finishReason: 'stop', usage }]);
    const checkedUsers: unknown[] = [];
    const fga = {
      check: async () => false,
      require: async (user: { id: string }) => {
        checkedUsers.push(user.id);
        if (user.id !== 'admin') throw new Error(`FGA denied for ${user.id}`);
      },
      filterAccessible: async () => [],
    };
    const { dataset } = await setup(codeAgent(model, []), undefined, fga);
    await dataset.addItem({ input: 'Clean the build', requestContext: { user: { id: 'admin' } } });
    await dataset.addItem({ input: 'Deploy', requestContext: { actor: true, organizationId: 'acme' } });

    const summary = await dataset.startExperiment({
      targetType: 'agent-controller',
      targetId: 'code',
      requestContext: { user: { id: 'caller' } },
    });

    expect(summary.results.map(result => result.error?.message)).toEqual([
      'FGA denied for caller',
      'FGA denied for caller',
      'FGA denied for caller',
    ]);
    expect(new Set(checkedUsers)).toEqual(new Set(['caller']));
    expect(model.doStreamCalls).toHaveLength(0);
  });

  it("keeps a trusted actor's tenant from the caller, not from an item's stored context", async () => {
    const model = streamModel([{ type: 'finish', finishReason: 'stop', usage }]);
    const checkedTenants: unknown[] = [];
    const fga = {
      check: async () => false,
      require: async () => {
        throw new Error('not used');
      },
      requireActor: async (_actor: unknown, { context }: { context?: { requestContext?: RequestContext } }) => {
        const tenant = context?.requestContext?.get('organizationId');
        checkedTenants.push(tenant);
        if (tenant !== 'trusted-org') throw new Error(`FGA denied for tenant ${tenant}`);
      },
      filterAccessible: async () => [],
    };
    const { dataset } = await setup(codeAgent(model, []), undefined, fga);
    await dataset.addItem({ input: 'Deploy', requestContext: { organizationId: 'trusted-org' } });

    const summary = await dataset.startExperiment({
      targetType: 'agent-controller',
      targetId: 'code',
      requestContext: { actor: true, organizationId: 'acme' },
    });

    expect(summary.results.map(result => result.error?.message)).toEqual([
      'FGA denied for tenant acme',
      'FGA denied for tenant acme',
    ]);
    expect(new Set(checkedTenants)).toEqual(new Set(['acme']));
    expect(model.doStreamCalls).toHaveLength(0);
  });

  it("authorizes the controller on the caller's context and gives the item's context only to the run", async () => {
    const model = streamModel([
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'Done.' },
      { type: 'text-end', id: 't' },
      { type: 'finish', finishReason: 'stop', usage },
    ]);
    const runProjects: unknown[] = [];
    const agent = new Agent({
      id: 'code-agent',
      name: 'code-agent',
      instructions: ({ requestContext }) => {
        runProjects.push(requestContext.get('projectId'));
        return 'You write code.';
      },
      model,
    });
    // Like a custom FGA resource mapping that reads the project from the request context.
    const fga = {
      check: async () => false,
      require: async (
        _user: unknown,
        { resource, context }: { resource: { type: string }; context?: { requestContext?: RequestContext } },
      ) => {
        const project = context?.requestContext?.get('projectId');
        if (resource.type === 'agent-controller' && project !== 'open') {
          throw new Error(`FGA denied for project ${project}`);
        }
      },
      filterAccessible: async () => [],
    };
    const { dataset } = await setup(agent, undefined, fga);
    await dataset.addItem({ input: 'Deploy', requestContext: { projectId: 'open' } });
    const lockedItem = await dataset.addItem({ input: 'Clean up', requestContext: { projectId: 'locked' } });
    const caller = (projectId: string) => ({ user: { id: 'caller' }, projectId });

    const locked = await dataset.startExperiment({
      targetType: 'agent-controller',
      targetId: 'code',
      requestContext: caller('locked'),
    });
    expect(locked.results.map(result => result.error?.message)).toEqual(Array(3).fill('FGA denied for project locked'));
    expect(model.doStreamCalls).toHaveLength(0);

    const open = await dataset.startExperiment({
      targetType: 'agent-controller',
      targetId: 'code',
      requestContext: caller('open'),
    });
    expect(open.results.map(result => result.error)).toEqual([null, null, null]);
    const { experimentId } = await dataset.createExperiment({ targetType: 'agent-controller', targetId: 'code' });
    const single = await dataset.runExperimentItem({
      experimentId,
      itemId: lockedItem.id,
      requestContext: caller('open'),
    });
    expect(single.result.error).toBeNull();
    // The item's conflicting value still reaches the agent in both entry points.
    expect(runProjects.filter(project => project === 'locked')).toHaveLength(2);
  });

  it('never starts the run when the item times out while its session is starting', async () => {
    const model = streamModel([
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'Ran anyway.' },
      { type: 'text-end', id: 't' },
      { type: 'finish', finishReason: 'stop', usage },
    ]);
    // A slow workspace stands in for slow session setup, such as a sandbox or a clone.
    const slowWorkspace = async () => {
      await new Promise(resolve => setTimeout(resolve, 300));
      return createMockWorkspace();
    };
    const { dataset, controller, sessionIds } = await setup(codeAgent(model, []), slowWorkspace);

    const summary = await dataset.startExperiment({
      targetType: 'agent-controller',
      targetId: 'code',
      itemTimeout: 50,
    });

    expect(summary.results[0]!.error?.message).toMatch(/timeout/i);
    await vi.waitFor(async () => {
      expect(sessionIds).toHaveLength(1);
      expect(await controller.getSession(sessionIds[0]!)).toBeUndefined();
    }, 5_000);
    expect(model.doStreamCalls).toHaveLength(0);
  });
});
