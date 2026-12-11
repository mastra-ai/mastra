import { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { compileBoardDefinition } from '../boards/define-board.js';
import type { BoardRegistry } from '../boards/index.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { guardPhaseTools } from './phase-tool-guard.js';
import { phaseGrantRefusal } from './self-review-gate.js';

const PROJECT_ID = '11111111-2222-4333-8444-555555555555';
const REVIEW = 'source_control_review_change_request';
const DEPLOY = 'deploy_preview';

/** The delivery board; QA grants `qaTools` and ends with `task_check`, Make grants `makeTools`. */
function deliveryBoard(qaTools: string[] = [REVIEW, DEPLOY], makeTools: string[] = []) {
  return compileBoardDefinition({
    id: 'delivery',
    name: 'Delivery',
    initialPhase: 'todo',
    phases: {
      todo: { name: 'To do', kind: 'resting', nextPhases: ['make'] },
      make: {
        name: 'Make',
        kind: 'working',
        runner: { context: 'work' },
        nextPhases: ['qa', 'done'],
        ...(makeTools.length ? { tools: makeTools } : {}),
      },
      qa: {
        name: 'QA',
        kind: 'working',
        runner: { context: 'review' },
        nextPhases: ['make', 'done'],
        outcomes: [
          { key: 'fix', label: 'Needs fixes', to: 'make' },
          { key: 'ship', label: 'Ship it', to: 'done' },
        ],
        ...(qaTools.length ? { tools: qaTools } : {}),
        exitTool: { id: 'task_check', approved: 'ship', refused: 'fix' },
      },
      done: { name: 'Done', kind: 'terminal' },
    },
  } as Parameters<typeof compileBoardDefinition>[0]);
}

function requestContext() {
  const context = new RequestContext();
  context.set('user', { workosId: 'user-1', organizationId: 'org-1' });
  context.set('controller', {
    resourceId: 'resource-1',
    threadId: 'thread-1',
    sessionId: 'resource-1',
    session: { id: 'session-1', ownerId: 'code', modeId: 'build' },
    getState: () => ({ factoryProjectId: PROJECT_ID }),
  });
  return context;
}

/** An issue card on the delivery board in `stage`, bound to this session as `role`. */
async function boundCard(storage: WorkItemsStorage, stage: string, role = stage === 'qa' ? 'review' : 'work') {
  const prepared = await storage.prepareRunStart({
    orgId: 'org-1',
    userId: 'user-1',
    factoryProjectId: PROJECT_ID,
    workItem: {
      input: {
        board: 'delivery',
        externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:1' },
        title: 'Ship the thing',
        stages: [stage],
        sessions: {},
        metadata: { authorTrusted: true },
      },
    },
    role,
    session: { sessionId: 'resource-1', branch: 'factory/item', threadId: 'thread-1' },
    resourceId: 'resource-1',
    kickoffKey: 'kickoff-1',
    kickoffMessage: null,
  });
  return prepared.item.id;
}

/** A session's toolset: a granted built-in, a granted custom tool, the exit tool and an ungranted tool. */
function sessionTools() {
  const ran = vi.fn();
  const tool = (id: string) =>
    createTool({
      id,
      description: id,
      inputSchema: z.object({}),
      execute: async () => {
        ran(id);
        return { ok: id };
      },
    });
  return {
    ran,
    tools: { [REVIEW]: tool(REVIEW), [DEPLOY]: tool(DEPLOY), task_check: tool('task_check'), notes: tool('notes') },
  };
}

function guarded(storage: WorkItemsStorage, boards: BoardRegistry, tools: ReturnType<typeof sessionTools>['tools']) {
  const context = requestContext();
  return guardPhaseTools(tools, tool =>
    phaseGrantRefusal({ requestContext: context, workItems: storage, boards, tool }),
  );
}

const call = (tools: Record<string, unknown>, id: string) =>
  (tools[id] as { execute: (input: object, context: object) => Promise<unknown> }).execute({}, {});

describe('the phase tool guard', () => {
  const boards: BoardRegistry = new Map([['delivery', deliveryBoard()]]);

  it('refuses a granted tool to a session working another phase, naming the phases that grant it', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await boundCard(storage, 'make');
    const { ran, tools } = sessionTools();
    const session = guarded(storage, boards, tools);

    await expect(call(session, REVIEW)).rejects.toThrow(`Make does not grant ${REVIEW}; only QA may call it.`);
    await expect(call(session, DEPLOY)).rejects.toThrow(`Make does not grant ${DEPLOY}; only QA may call it.`);
    expect(ran).not.toHaveBeenCalled();
    // A tool no phase grants stays open.
    await expect(call(session, 'notes')).resolves.toEqual({ ok: 'notes' });
  });

  it('runs a granted tool for the session working the phase that grants it', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await boundCard(storage, 'qa');
    const { ran, tools } = sessionTools();
    const session = guarded(storage, boards, tools);

    await expect(call(session, REVIEW)).resolves.toEqual({ ok: REVIEW });
    await expect(call(session, DEPLOY)).resolves.toEqual({ ok: DEPLOY });
    expect(ran.mock.calls).toEqual([[REVIEW], [DEPLOY]]);
  });

  it('leaves every tool to every phase on a board that grants it in none', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await boundCard(storage, 'make');
    const { tools } = sessionTools();
    const session = guarded(storage, new Map([['delivery', deliveryBoard([])]]), tools);

    await expect(call(session, REVIEW)).resolves.toEqual({ ok: REVIEW });
    await expect(call(session, DEPLOY)).resolves.toEqual({ ok: DEPLOY });
  });

  it('refuses a session from an earlier phase once the card reaches the phase that grants it', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const id = await boundCard(storage, 'make');
    await storage.update({ orgId: 'org-1', id, userId: 'user-1', patch: { stages: ['qa'] } });
    const { ran, tools } = sessionTools();
    const session = guarded(storage, boards, tools);

    await expect(call(session, DEPLOY)).rejects.toThrow(
      `QA grants ${DEPLOY} only to the session working it; this session works the card in another phase.`,
    );
    expect(ran).not.toHaveBeenCalled();
  });

  it("lets a phase's exit tool end it even where another phase grants it", async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    await boundCard(storage, 'qa');
    const exitGrantedInMake = deliveryBoard([REVIEW, DEPLOY], ['task_check']);
    const { tools } = sessionTools();
    const session = guarded(storage, new Map([['delivery', exitGrantedInMake]]), tools);

    await expect(call(session, 'task_check')).resolves.toEqual({ ok: 'task_check' });
  });

  it('leaves a session working no card alone', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const { tools } = sessionTools();
    await expect(call(guarded(storage, boards, tools), REVIEW)).resolves.toEqual({ ok: REVIEW });
  });

  it('wraps a tool whose execute is an inherited getter, running it when allowed and refusing it when not', async () => {
    class GetterTool {
      readonly id = DEPLOY;
      get execute() {
        return async () => ({ ok: DEPLOY });
      }
    }
    const tools = { [DEPLOY]: new GetterTool() } as never;
    const allowed = guardPhaseTools(tools, async () => undefined);
    await expect((allowed[DEPLOY] as { execute: () => Promise<unknown> }).execute()).resolves.toEqual({ ok: DEPLOY });
    const refused = guardPhaseTools(tools, async () => 'Not here.');
    await expect((refused[DEPLOY] as { execute: () => Promise<unknown> }).execute()).rejects.toThrow('Not here.');
  });

  it('wraps a tool whose own execute field shadows an inherited getter-only execute', async () => {
    class Base {
      get execute(): () => Promise<unknown> {
        return async () => ({ ok: 'base' });
      }
    }
    class Field extends Base {
      // Defined on the instance, so it shadows the base getter.
      declare execute: () => Promise<unknown>;
      constructor() {
        super();
        Object.defineProperty(this, 'execute', {
          value: async () => ({ ok: DEPLOY }),
          enumerable: true,
          writable: true,
        });
      }
    }
    const tools = { [DEPLOY]: new Field() } as never;
    const allowed = guardPhaseTools(tools, async () => undefined);
    await expect((allowed[DEPLOY] as { execute: () => Promise<unknown> }).execute()).resolves.toEqual({ ok: DEPLOY });
    const refused = guardPhaseTools(tools, async () => 'Not here.');
    await expect((refused[DEPLOY] as { execute: () => Promise<unknown> }).execute()).rejects.toThrow('Not here.');
  });

  it('keeps a metadata getter and a method backed by a private field working on the wrapped tool', async () => {
    class PrivateTool {
      #description = 'Deploy a preview.';
      get description() {
        return this.#description;
      }
      describe() {
        return this.#description;
      }
      async execute() {
        return { ok: this.#description };
      }
    }
    const wrapped = guardPhaseTools({ [DEPLOY]: new PrivateTool() } as never, async () => undefined)[
      DEPLOY
    ] as PrivateTool;
    expect(wrapped.description).toBe('Deploy a preview.');
    expect(wrapped.describe()).toBe('Deploy a preview.');
    await expect(wrapped.execute()).resolves.toEqual({ ok: 'Deploy a preview.' });
    const refused = guardPhaseTools({ [DEPLOY]: new PrivateTool() } as never, async () => 'Not here.')[
      DEPLOY
    ] as PrivateTool;
    expect(refused.description).toBe('Deploy a preview.');
    await expect(refused.execute()).rejects.toThrow('Not here.');
  });

  it('wraps a frozen tool, and a tool with its own execute getter, keeping them enumerable', async () => {
    const frozen = Object.freeze({ id: DEPLOY, description: 'Frozen', execute: async () => ({ ok: 'frozen' }) });
    const getter = {
      id: DEPLOY,
      get execute() {
        return async () => ({ ok: 'getter' });
      },
    };
    for (const [tool, ok] of [
      [frozen, 'frozen'],
      [getter, 'getter'],
    ] as const) {
      const allowed = guardPhaseTools({ [DEPLOY]: tool } as never, async () => undefined)[DEPLOY] as {
        execute: () => Promise<unknown>;
      };
      await expect(allowed.execute()).resolves.toEqual({ ok });
      expect({ ...allowed }).toMatchObject({ id: DEPLOY, execute: expect.any(Function) });
      expect(Object.keys(allowed)).toContain('execute');
      const refused = guardPhaseTools({ [DEPLOY]: tool } as never, async () => 'Not here.')[DEPLOY] as {
        execute: () => Promise<unknown>;
      };
      await expect(refused.execute()).rejects.toThrow('Not here.');
      await expect({ ...refused }.execute()).rejects.toThrow('Not here.');
    }
  });

  it('keeps each tool what it was apart from the check', () => {
    const { tools } = sessionTools();
    const wrapped = guardPhaseTools(tools, async () => undefined);
    expect(Object.keys(wrapped)).toEqual(Object.keys(tools));
    expect(Object.getPrototypeOf(wrapped[REVIEW])).toBe(Object.getPrototypeOf(tools[REVIEW]));
    expect(wrapped[REVIEW]).toMatchObject({ id: REVIEW, description: REVIEW, inputSchema: tools[REVIEW]!.inputSchema });
  });

  it('leaves the tools that end a phase and the change request tool, which checks itself, unwrapped', () => {
    const own = { execute: async () => 'ran' };
    const ending = {
      factory_report_outcome: own,
      factory_self_review: own,
      source_control_create_change_request: own,
    };
    const wrapped = guardPhaseTools(
      ending,
      async () => 'refused',
      tool => tool === 'source_control_create_change_request',
    );
    for (const tool of Object.values(wrapped)) expect(tool).toBe(own);
  });

  it('guards a configured tool named like the change request tool, which has none of its checks', async () => {
    const configured = { source_control_create_change_request: { execute: async () => 'opened' } };
    const wrapped = guardPhaseTools(configured, async () => 'Make does not grant it.');
    await expect((wrapped.source_control_create_change_request as any).execute({})).rejects.toThrow(
      'Make does not grant it.',
    );
  });
});
