/**
 * The workflow storage version durable agents store their new runs in.
 *
 * Kept outside `src/agent/durable/` so the `durable-other-storage-version`
 * Vitest project, which flips the defaults, doesn't run it: these tests pin the
 * defaults users get.
 */
import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { DurableStepIds } from '../durable/constants';
import { createDurableAgent } from '../durable/create-durable-agent';
import { createEventedAgent } from '../durable/create-evented-agent';
import { globalRunRegistry } from '../durable/run-registry';
import type { ExecutionEngineDefaults } from '../streams/execution-policy';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/**
 * Calls the approval-gated tool, so the run suspends and stays stored. With
 * `answerAfterTool`, answers once the transcript holds the tool's result, so a
 * restarted process makes the call the first one would have made.
 */
function createModel({ answerAfterTool = false } = {}) {
  let nextCallId = 1;
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      const answered = answerAfterTool && prompt.some(message => message.role === 'tool');
      const parts = answered
        ? [
            { type: 'text-start', id: 'text-1' },
            { type: 'text-delta', id: 'text-1', delta: 'done' },
            { type: 'text-end', id: 'text-1' },
            { type: 'finish', finishReason: 'stop', usage },
          ]
        : [
            {
              type: 'tool-call',
              toolCallType: 'function',
              toolCallId: `call-${nextCallId++}`,
              toolName: 'approvalTool',
              input: '{}',
              providerExecuted: false,
            },
            { type: 'finish', finishReason: 'tool-calls', usage },
          ];
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'id-1', modelId: 'mock-model-id', timestamp: new Date(0) },
          ...parts,
        ] as any),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
}

function fakeLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), trackException: vi.fn() } as any;
}

/** `inherited-evented` is a plain Agent that gets the evented engine from Mastra's `durable` defaults. */
type AgentKind = 'durable' | 'evented' | 'native-default' | 'native-evented' | 'inherited-evented';

const defaultVersion: Record<AgentKind, 1 | 2> = {
  durable: 1,
  'native-default': 1,
  evented: 2,
  'native-evented': 2,
  'inherited-evented': 2,
};

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  globalRunRegistry.clear();
});

/**
 * Registers an agent of `kind` on a new Mastra over `storage`, as a process would at startup. `storageVersion` is the
 * agent's own setting, `mastraStorageVersion` the one in Mastra's `durable` defaults.
 */
function registerAgent(
  kind: AgentKind,
  {
    storage,
    storageVersion,
    mastraStorageVersion,
    mastraDurableDefaults,
    answerAfterTool,
    execute = async () => 'approved',
  }: {
    storage: InMemoryStore;
    storageVersion?: 1 | 2;
    mastraStorageVersion?: 1 | 2;
    /** Other keys of Mastra's `durable` defaults. */
    mastraDurableDefaults?: ExecutionEngineDefaults;
    answerAfterTool?: boolean;
    execute?: () => Promise<string>;
  },
) {
  const pubsub = new EventEmitterPubSub();
  const executionEngine = kind === 'native-default' ? 'default' : kind === 'native-evented' ? 'evented' : undefined;
  const mastraDurable: ExecutionEngineDefaults = {
    ...mastraDurableDefaults,
    ...(kind === 'inherited-evented' ? { executionEngine: 'evented' as const } : {}),
    ...(mastraStorageVersion ? { storageVersion: mastraStorageVersion } : {}),
  };
  const agent = new Agent({
    durable: executionEngine
      ? { executionEngine, storageVersion }
      : kind === 'inherited-evented' && storageVersion
        ? { storageVersion }
        : undefined,
    id: 'version-agent',
    name: 'Version Agent',
    instructions: 'Use the tool.',
    model: createModel({ answerAfterTool }) as LanguageModelV2,
    tools: {
      approvalTool: createTool({
        id: 'approvalTool',
        description: 'approval-gated tool',
        inputSchema: z.object({}),
        requireApproval: true,
        execute,
      }),
    },
  });
  const wrapper =
    kind === 'evented'
      ? createEventedAgent({ agent, pubsub, storageVersion })
      : kind === 'durable'
        ? createDurableAgent({ agent, pubsub, storageVersion })
        : undefined;
  const logger = fakeLogger();
  const mastra = new Mastra({
    logger,
    storage,
    pubsub,
    agents: { versionAgent: wrapper ?? agent },
    ...(Object.keys(mastraDurable).length ? { durable: mastraDurable } : {}),
  });
  cleanups.push(
    () => mastra.shutdown(),
    () => pubsub.close(),
  );
  return { agent: wrapper ?? agent, logger };
}

/**
 * Registers an agent and suspends one run at a tool approval. Returns the
 * stored run's id and storage version, and the warnings logged.
 */
async function storeOneRun(
  kind: AgentKind,
  {
    storage = new InMemoryStore(),
    storageVersion,
    mastraStorageVersion,
    mastraDurableDefaults,
    journal = true,
    answerAfterTool,
  }: {
    storage?: InMemoryStore;
    storageVersion?: 1 | 2;
    mastraStorageVersion?: 1 | 2;
    mastraDurableDefaults?: ExecutionEngineDefaults;
    journal?: boolean;
    answerAfterTool?: boolean;
  } = {},
) {
  if (!journal) vi.spyOn(storage.stores!.workflows!, 'supportsRunJournal').mockReturnValue(false);
  const { agent, logger } = registerAgent(kind, {
    storage,
    storageVersion,
    mastraStorageVersion,
    mastraDurableDefaults,
    answerAfterTool,
  });

  const onSuspended = vi.fn();
  const stream: any = await agent.stream('Go', { onSuspended });
  if (typeof stream.cleanup === 'function') cleanups.push(() => stream.cleanup());
  await vi.waitFor(() => expect(onSuspended).toHaveBeenCalled());

  const workflows = (await storage.getStore('workflows'))!;
  const { runs } = await workflows.listWorkflowRuns({ workflowName: DurableStepIds.AGENTIC_LOOP });
  expect(runs).toHaveLength(1);
  const warnings: string[] = logger.warn.mock.calls.map((call: unknown[]) => String(call[0]));
  return { runId: runs[0]!.runId, storedVersion: runs[0]!.storageVersion ?? 1, warnings };
}

describe.each(['durable', 'evented', 'native-default', 'native-evented', 'inherited-evented'] as const)(
  '%s agent storage version',
  kind => {
    it(`stores new runs as version ${defaultVersion[kind]} by default`, async () => {
      const { storedVersion, warnings } = await storeOneRun(kind);
      expect(storedVersion).toBe(defaultVersion[kind]);
      expect(warnings.filter(w => w.includes('storageVersion'))).toEqual([]);
    });

    it.each([1, 2] as const)('stores new runs as version %i when storageVersion asks for it', async storageVersion => {
      const { storedVersion } = await storeOneRun(kind, { storageVersion });
      expect(storedVersion).toBe(storageVersion);
    });

    // A user who never set storageVersion must not be told about version 2 on a store that can't hold it.
    it('stores new runs as version 1 without a warning by default when the store has no version 2 support', async () => {
      const { storedVersion, warnings } = await storeOneRun(kind, { journal: false });
      expect(storedVersion).toBe(1);
      expect(warnings.filter(w => w.includes('storageVersion'))).toEqual([]);
    });

    it('stores new runs as version 1 with a warning when storageVersion: 2 is set and the store has no version 2 support', async () => {
      const { storedVersion, warnings } = await storeOneRun(kind, { storageVersion: 2, journal: false });
      expect(storedVersion).toBe(1);
      expect(warnings.filter(w => w.includes('storageVersion: 2'))).toEqual([
        expect.stringMatching(/'version-agent' sets storageVersion: 2, .*storing new runs as version 1/),
      ]);
    });
  },
);

it.each([
  { kind: 'durable', storageVersion: 2, expected: 1 },
  { kind: 'evented', storageVersion: 2, expected: 1 },
  { kind: 'native-default', storageVersion: 2, expected: 1 },
  { kind: 'native-evented', storageVersion: 2, expected: 1 },
  { kind: 'evented', storageVersion: undefined, expected: 0 },
  { kind: 'native-evented', storageVersion: undefined, expected: 0 },
] as const)(
  '$kind agent with storageVersion $storageVersion warns $expected times over three runs without version 2 support',
  async ({ kind, storageVersion, expected }) => {
    const storage = new InMemoryStore();
    vi.spyOn(storage.stores!.workflows!, 'supportsRunJournal').mockReturnValue(false);
    const { agent, logger } = registerAgent(kind, { storage, storageVersion });

    for (let i = 0; i < 3; i++) {
      const onSuspended = vi.fn();
      const stream: any = await agent.stream('Go', { onSuspended });
      if (typeof stream.cleanup === 'function') cleanups.push(() => stream.cleanup());
      await vi.waitFor(() => expect(onSuspended).toHaveBeenCalled());
    }

    const { runs } = await (await storage.getStore('workflows'))!.listWorkflowRuns({
      workflowName: DurableStepIds.AGENTIC_LOOP,
    });
    expect(runs).toHaveLength(3);
    const warnings = logger.warn.mock.calls.filter(([message]: [unknown]) =>
      String(message).includes('storageVersion'),
    );
    expect(warnings).toHaveLength(expected);
  },
);

// A store can need its connection to know whether it supports version 2.
it.each(['durable', 'evented', 'native-default', 'native-evented'] as const)(
  '%s agent stores a version 2 run without a warning when the store learns on init that it supports it',
  async kind => {
    const storage = new InMemoryStore();
    let connected = false;
    const init = storage.init.bind(storage);
    vi.spyOn(storage, 'init').mockImplementation(async () => {
      await init();
      connected = true;
    });
    vi.spyOn(storage.stores!.workflows!, 'supportsRunJournal').mockImplementation(() => connected);

    const { storedVersion, warnings } = await storeOneRun(kind, { storage, storageVersion: 2 });

    expect(storedVersion).toBe(2);
    expect(warnings.filter(w => w.includes('storageVersion'))).toEqual([]);
  },
);

// Mastra's `durable.storageVersion` applies to every agent that doesn't set its own, wrappers included, ahead of the
// engine's default.
describe.each(['durable', 'evented', 'native-default', 'native-evented', 'inherited-evented'] as const)(
  "%s agent storage version from Mastra's durable defaults",
  kind => {
    // Only a storageVersion the user wrote on Mastra counts: its other durable defaults leave the engine's default.
    it.each([{ executionEngine: 'evented' }, { executionEngine: 'evented', maxSteps: 5 }] as const)(
      `stores new runs as version ${defaultVersion[kind]} when Mastra's durable defaults are %j`,
      async mastraDurableDefaults => {
        const { storedVersion } = await storeOneRun(kind, { mastraDurableDefaults });
        expect(storedVersion).toBe(defaultVersion[kind]);
      },
    );

    it.each([1, 2] as const)('stores new runs as version %i when Mastra sets it', async mastraStorageVersion => {
      const { storedVersion, warnings } = await storeOneRun(kind, { mastraStorageVersion });
      expect(storedVersion).toBe(mastraStorageVersion);
      expect(warnings.filter(w => w.includes('storageVersion'))).toEqual([]);
    });

    it.each([
      { storageVersion: 1, mastraStorageVersion: 2 },
      { storageVersion: 2, mastraStorageVersion: 1 },
    ] as const)(
      "stores new runs as version $storageVersion when the agent sets it over Mastra's $mastraStorageVersion",
      async ({ storageVersion, mastraStorageVersion }) => {
        const { storedVersion } = await storeOneRun(kind, { storageVersion, mastraStorageVersion });
        expect(storedVersion).toBe(storageVersion);
      },
    );

    // Mastra's setting is the user's own config, so asking it for version 2 warns like the agent's own would.
    it('stores new runs as version 1 with a warning when Mastra sets storageVersion: 2 and the store has no version 2 support', async () => {
      const { storedVersion, warnings } = await storeOneRun(kind, { mastraStorageVersion: 2, journal: false });
      expect(storedVersion).toBe(1);
      expect(warnings.filter(w => w.includes('storageVersion: 2'))).toEqual([
        expect.stringMatching(/'version-agent' sets storageVersion: 2, .*storing new runs as version 1/),
      ]);
    });
  },
);

// Evented agents stored new runs as version 1 until their default became version 2. A run suspended
// then must still finish after an upgrade, in the version it was stored in.
describe.each(['evented', 'native-evented', 'inherited-evented'] as const)('%s agent run stored as version 1', kind => {
  it('finishes after a restart onto the version 2 default', async () => {
    const storage = new InMemoryStore();
    const { runId, storedVersion } = await storeOneRun(kind, { storage, storageVersion: 1, answerAfterTool: true });
    expect(storedVersion).toBe(1);
    for (const cleanup of cleanups.splice(0)) await cleanup();
    globalRunRegistry.clear();

    const execute = vi.fn(async () => 'approved');
    const { agent } = registerAgent(kind, { storage, answerAfterTool: true, execute });
    const result = await agent.approveToolCallGenerate({ runId, toolCallId: 'call-1' });

    expect(result.text).toBe('done');
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe.each(['default', 'evented'] as const)('native %s durable step limit', executionEngine => {
  it.each([
    { defaultMaxSteps: undefined, callMaxSteps: undefined, expected: 1 },
    { defaultMaxSteps: 2, callMaxSteps: undefined, expected: 2 },
    { defaultMaxSteps: 2, callMaxSteps: 3, expected: 3 },
  ])(
    'makes $expected model requests with the configured step limit',
    async ({ defaultMaxSteps, callMaxSteps, expected }) => {
      const model = createModel();
      const requests = vi.spyOn(model, 'doStream');
      const agent = new Agent({
        id: 'limited-agent',
        name: 'Limited Agent',
        instructions: 'Use the tool.',
        model,
        durable: { executionEngine, maxSteps: 1 },
        defaultOptions: defaultMaxSteps === undefined ? undefined : { maxSteps: defaultMaxSteps },
        tools: {
          approvalTool: createTool({
            id: 'approvalTool',
            description: 'A tool to call repeatedly.',
            inputSchema: z.object({}),
            execute: async () => 'done',
          }),
        },
      });
      const pubsub = new EventEmitterPubSub();
      const mastra = new Mastra({ agents: { agent }, storage: new InMemoryStore(), pubsub, logger: false });
      cleanups.push(
        () => mastra.shutdown(),
        () => pubsub.close(),
      );

      const result = await agent.generate('Go', callMaxSteps === undefined ? undefined : { maxSteps: callMaxSteps });
      expect(result.finishReason).toBe('tool-calls');
      expect(requests).toHaveBeenCalledTimes(expected);
    },
  );
});
