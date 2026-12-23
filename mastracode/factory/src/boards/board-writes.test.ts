import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LibSQLFactoryStorage } from '@mastra/libsql';
import { PgFactoryStorage } from '@mastra/pg';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { projectSkillNamesOf } from '../skills/catalog.js';
import type { EmitAuditInput } from '../storage/domains/audit/domain.js';
import { isAppBoard, StoredBoardsStorage } from '../storage/domains/boards/base.js';
import type { StoredPhaseInput } from '../storage/domains/boards/base.js';
import { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import type { UpdateFactoryProjectInput } from '../storage/domains/projects/base.js';
import { SkillOverridesStorage } from '../storage/domains/skill-overrides/base.js';
import { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import type { BoardAgent } from './board-agents.js';
import { projectModelPacksOf } from './board-model-packs.js';
import { BoardWriteError, BoardWrites } from './board-writes.js';
import type { BoardWriter } from './board-writes.js';
import { defineBoard } from './define-board.js';
import { isUntouchedReviewSeed, ProjectBoardCache } from './project-boards.js';
import type { ProjectAgents } from './project-boards.js';
import { createBoardRegistry } from './registry.js';
import type { InstalledBoard } from './registry.js';
import { reviewBoard } from './review.js';
import { boardForWorkItem } from './semantics.js';
import { boardDefinitionOf } from './stored-board.js';
import { workBoard } from './work.js';

const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;

const bugs = {
  key: 'bugs',
  name: 'Bugs',
  phases: [
    { key: 'reported', name: 'Reported', kind: 'resting', nextPhases: ['fixing'] },
    { key: 'fixing', name: 'Fixing', kind: 'working', runner: { context: 'work' }, nextPhases: ['fixed'] },
    { key: 'fixed', name: 'Fixed', kind: 'terminal' },
  ],
} satisfies { key: string; name: string; phases: StoredPhaseInput[] };

/** The error a write is refused with. */
async function refusal(write: () => Promise<unknown>): Promise<BoardWriteError> {
  try {
    await write();
  } catch (error) {
    if (error instanceof BoardWriteError) return error;
    throw error;
  }
  throw new Error('expected the write to be refused');
}

describe.each(['libsql', ...(postgresUrl ? ['postgres'] : [])])('board writes on %s', backend => {
  async function setup(
    host: { agents?: ProjectAgents['list']; codeBoards?: readonly InstalledBoard[]; servesModelPacks?: false } = {},
  ) {
    let url = ':memory:';
    if (backend === 'libsql') {
      const dir = mkdtempSync(join(tmpdir(), 'factory-board-writes-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      url = `file:${join(dir, 'factory.db')}`;
    }
    const factoryStorage =
      backend === 'postgres'
        ? new PgFactoryStorage({ id: `board-writes-${randomUUID()}`, connectionString: postgresUrl! })
        : new LibSQLFactoryStorage({ id: `board-writes-${randomUUID()}`, url });
    const projects = factoryStorage.registerDomain(new FactoryProjectsStorage());
    const workItems = factoryStorage.registerDomain(new WorkItemsStorage());
    const storage = factoryStorage.registerDomain(new StoredBoardsStorage());
    const skillOverrides = factoryStorage.registerDomain(new SkillOverridesStorage());
    await factoryStorage.init();
    onTestFinished(() => factoryStorage.close());

    const orgId = `org-${randomUUID()}`;
    const project = await projects.create({ orgId, userId: 'admin', input: { name: 'Acme' } });
    const scope = { orgId, factoryProjectId: project.id };
    const boards = new ProjectBoardCache({
      codeRegistry: createBoardRegistry({ boards: host.codeBoards ?? [] }),
      storage,
      projects,
      projectSkills: projectSkillNamesOf(skillOverrides),
      ...(host.agents ? { projectAgents: { list: host.agents } } : {}),
      // As MastraFactory wires it: a phase names a pack of the set the project's runs route on.
      ...(host.servesModelPacks === false ? {} : { projectModelPacks: projectModelPacksOf(projects) }),
      recheckMs: 0,
      warn: () => {},
    });
    const audits: EmitAuditInput[] = [];
    const writer: BoardWriter = { id: 'admin', audit: async input => void audits.push(input) };
    const writes = new BoardWrites({ storage, boards, workItems });
    const served = async (key: string) => (await boards.describe(scope)).registry.get(key);
    const updateProject = (input: UpdateFactoryProjectInput) => projects.update({ orgId, id: project.id, input });
    return { storage, workItems, skillOverrides, scope, boards, writes, writer, audits, served, updateProject };
  }

  const supportBugs = {
    ...bugs,
    phases: bugs.phases.map(phase =>
      phase.key === 'fixing' ? { ...phase, runner: { context: 'work', agentId: 'support-agent' } } : phase,
    ),
  };
  const NO_SUCH_AGENT =
    "Board 'bugs' phase 'fixing' runs on agent 'support-agent', but this project has no such agent.";

  it('refuses a board that names an agent its project does not have, on create and on edit', async () => {
    const { writes, writer, scope, storage } = await setup();

    const created = await refusal(() => writes.create(scope, supportBugs, writer));
    expect(created).toMatchObject({ status: 422, code: 'unknown_agent', message: NO_SUCH_AGENT });
    expect(await storage.get(scope, 'bugs')).toBeNull();

    await writes.create(scope, bugs, writer);
    const { key: _key, ...definition } = supportBugs;
    expect(
      await refusal(() => writes.replace(scope, 'bugs', definition, { expectedRevision: 1, writer })),
    ).toMatchObject({ status: 422, code: 'unknown_agent' });
    expect((await storage.get(scope, 'bugs'))?.revision).toBe(1);
  });

  it('stores a board that names an agent of its project, and flags it once the project loses the agent', async () => {
    const agents: BoardAgent[] = [{ id: 'support-agent', name: 'Support' }];
    const { writes, writer, scope, boards } = await setup({ agents: async () => agents });

    await writes.create(scope, supportBugs, writer);
    const kept = await boards.describe(scope);
    expect(kept.registry.get('bugs')?.phases.fixing?.runner?.agentId).toBe('support-agent');
    expect(kept.details.get('bugs')?.problems).toEqual([]);
    expect(kept.agents).toEqual([
      { id: 'code-agent', name: 'Code agent' },
      { id: 'support-agent', name: 'Support' },
    ]);

    // No board is written in between: the next load reads the project's agents again.
    agents.length = 0;
    const lost = await boards.describe(scope);
    expect(lost.registry.get('bugs')?.phases.fixing?.runner?.agentId).toBe('support-agent');
    expect(lost.details.get('bugs')?.problems).toEqual([NO_SUCH_AGENT]);
    expect(lost.agents).toEqual([{ id: 'code-agent', name: 'Code agent' }]);
  });

  it('flags a code board that names an agent its project does not have', async () => {
    const triage = defineBoard({
      id: 'triage',
      name: 'Triage',
      initialPhase: 'inbox',
      phases: {
        inbox: { name: 'Inbox', kind: 'resting', nextPhases: ['sorting'] },
        sorting: { name: 'Sorting', kind: 'working', runner: { agentId: 'support-agent' }, nextPhases: ['inbox'] },
      },
    });
    const problem = "Board 'triage' phase 'sorting' runs on agent 'support-agent', but this project has no such agent.";

    const without = await setup({ codeBoards: [triage] });
    expect((await without.boards.describe(without.scope)).details.get('triage')?.problems).toEqual([problem]);

    const withAgent = await setup({ codeBoards: [triage], agents: async () => [{ id: 'support-agent' }] });
    expect((await withAgent.boards.describe(withAgent.scope)).details.get('triage')?.problems).toEqual([]);
  });

  it("fails a write, and still serves the boards, while the project's agents cannot be read", async () => {
    let readable = true;
    const { writes, writer, scope, boards, storage } = await setup({
      agents: async () => {
        if (!readable) throw new Error('agents are down');
        return [{ id: 'support-agent' }];
      },
    });
    await writes.create(scope, supportBugs, writer);

    readable = false;
    // Not a 422: the project may well have the agent.
    await expect(writes.create(scope, { ...supportBugs, key: 'chores' }, writer)).rejects.toThrow('agents are down');
    expect(await storage.get(scope, 'chores')).toBeNull();
    const unread = await boards.describe(scope);
    expect(unread.details.get('bugs')?.problems).toEqual([NO_SUCH_AGENT]);
    expect(unread.agents).toEqual([{ id: 'code-agent', name: 'Code agent' }]);

    readable = true;
    expect((await boards.describe(scope)).details.get('bugs')?.problems).toEqual([]);
  });

  it('refuses a list of project agents with an id that is not one, or one listed twice', async () => {
    let agents: BoardAgent[] = [{ id: 'support agent' }];
    const { writes, writer, scope } = await setup({ agents: async () => agents });

    await expect(writes.create(scope, bugs, writer)).rejects.toThrow(
      "Project agent 'support agent' is not an agent id.",
    );
    agents = [{ id: 'support-agent' }, { id: 'support-agent' }];
    await expect(writes.create(scope, bugs, writer)).rejects.toThrow("Project agent 'support-agent' is listed twice.");
    agents = [{ id: 'Code-Agent' }];
    await expect(writes.create(scope, bugs, writer)).rejects.toThrow("Project agent 'Code-Agent' is not an agent id.");
  });

  const strong = {
    id: 'strong',
    name: 'Strong',
    models: [{ modelId: 'anthropic/claude-opus-4-6', thinkingLevel: 'high' as const }],
  };
  const cheap = {
    id: 'cheap',
    name: 'Cheap',
    models: [{ modelId: 'deepseek/deepseek-flash', thinkingLevel: 'medium' as const }],
  };
  const cheapBugs = {
    ...bugs,
    phases: bugs.phases.map(phase =>
      phase.key === 'fixing'
        ? { ...phase, runner: { context: 'work', model: { kind: 'pack', packId: cheap.id } } }
        : phase,
    ),
  };
  const flash = { kind: 'model', modelId: 'deepseek/deepseek-flash', thinkingLevel: 'high' } as const;
  const flashBugs = {
    ...bugs,
    phases: bugs.phases.map(phase =>
      phase.key === 'fixing' ? { ...phase, runner: { context: 'work', model: flash } } : phase,
    ),
  };
  const NO_SUCH_PACK =
    "Board 'bugs' phase 'fixing' names model pack 'cheap', which this project doesn't have: its runs use the default pack.";

  it('refuses a board that names a model pack its project does not have, on create and on edit', async () => {
    const { writes, writer, scope, storage, updateProject } = await setup();
    await updateProject({ modelPackSet: { modelPacks: [strong], defaultModelPackId: strong.id } });

    const created = await refusal(() => writes.create(scope, cheapBugs, writer));
    expect(created).toMatchObject({ status: 422, code: 'unknown_model_pack', message: NO_SUCH_PACK });
    // Checked for no project, as `upsertBoard()` checks a board before it reaches any: packs are a project's own.
    expect(() => writes.validate({ ...cheapBugs, key: 'chores' })).toThrow(/names model pack 'cheap'/);
    expect(await storage.get(scope, 'bugs')).toBeNull();

    await writes.create(scope, bugs, writer);
    const { key: _key, ...definition } = cheapBugs;
    expect(
      await refusal(() => writes.replace(scope, 'bugs', definition, { expectedRevision: 1, writer })),
    ).toMatchObject({ status: 422, code: 'unknown_model_pack' });
    expect((await storage.get(scope, 'bugs'))?.revision).toBe(1);
  });

  it("stores a board that names one of its project's model packs, and flags it once the pack is deleted", async () => {
    const { writes, writer, scope, boards, updateProject } = await setup();
    await updateProject({ modelPackSet: { modelPacks: [strong, cheap], defaultModelPackId: strong.id } });

    await writes.create(scope, cheapBugs, writer);
    const kept = await boards.describe(scope);
    expect(kept.registry.get('bugs')?.phases.fixing?.runner?.model).toEqual({ kind: 'pack', packId: 'cheap' });
    expect(kept.details.get('bugs')?.problems).toEqual([]);
    // The board names the pack by id; the packs it offers carry their models for the picker.
    expect(kept.modelPacks).toEqual({ modelPacks: [strong, cheap], defaultModelPackId: 'strong' });

    // Renamed, the phase still names it; no board is written in between.
    await updateProject({
      modelPackSet: { modelPacks: [strong, { ...cheap, name: 'Budget' }], defaultModelPackId: strong.id },
    });
    const renamed = await boards.describe(scope);
    expect(renamed.details.get('bugs')?.problems).toEqual([]);
    expect(renamed.modelPacks?.modelPacks[1]).toEqual({ ...cheap, name: 'Budget' });

    await updateProject({ modelPackSet: { modelPacks: [strong], defaultModelPackId: strong.id } });
    const lost = await boards.describe(scope);
    expect(lost.registry.get('bugs')?.phases.fixing?.runner?.model).toEqual({ kind: 'pack', packId: 'cheap' });
    expect(lost.details.get('bugs')?.problems).toEqual([NO_SUCH_PACK]);
  });

  it('stores a phase on a single model without checking it against the packs', async () => {
    const { writes, writer, scope, boards, updateProject } = await setup();
    await updateProject({ modelPackSet: { modelPacks: [strong], defaultModelPackId: strong.id } });

    await writes.create(scope, flashBugs, writer);
    const described = await boards.describe(scope);
    expect(described.registry.get('bugs')?.phases.fixing?.runner?.model).toEqual(flash);
    expect(described.details.get('bugs')?.problems).toEqual([]);
  });

  it("names no pack on a phase where the project's runs use each person's own packs", async () => {
    const { writes, writer, scope, boards, updateProject } = await setup();
    await updateProject({ modelPackSet: { modelPacks: [strong, cheap], defaultModelPackId: strong.id } });
    await writes.create(scope, cheapBugs, writer);

    await updateProject({ modelScope: 'user' });
    const personal = await boards.describe(scope);
    // Empty, not null: null is a host that serves no phase packs, which can't say the project has none.
    expect(personal.modelPacks).toEqual({ modelPacks: [], defaultModelPackId: null });
    expect(personal.details.get('bugs')?.problems).toEqual([NO_SUCH_PACK]);
    expect(
      await refusal(() => writes.create(scope, { ...cheapBugs, key: 'chores', name: 'Chores' }, writer)),
    ).toMatchObject({ status: 422, code: 'unknown_model_pack' });
    expect(
      await refusal(() => writes.create(scope, { ...flashBugs, key: 'chores', name: 'Chores' }, writer)),
    ).toMatchObject({
      status: 422,
      code: 'unknown_model_pack',
      message: expect.stringContaining("names model 'deepseek/deepseek-flash'"),
    });

    // Taking the pack off the phase is the edit that clears the problem.
    const { key: _key, ...withoutPack } = bugs;
    await writes.replace(scope, 'bugs', withoutPack, { expectedRevision: 1, writer });
    expect((await boards.describe(scope)).details.get('bugs')?.problems).toEqual([]);
  });

  it('saves boards as before on a host that serves no phase packs, and refuses one naming a pack', async () => {
    // Platform's host today: its projects have packs, but it doesn't pass them to the boards.
    const { writes, writer, scope, boards, storage, updateProject } = await setup({ servesModelPacks: false });
    await updateProject({ modelPackSet: { modelPacks: [strong, cheap], defaultModelPackId: strong.id } });

    await writes.create(scope, bugs, writer);
    const served = await boards.describe(scope);
    expect(served.modelPacks).toBeNull();
    expect(served.details.get('bugs')?.problems).toEqual([]);

    // Nothing here can check the pack against a set, so the board can't name one.
    expect(
      await refusal(() => writes.create(scope, { ...cheapBugs, key: 'chores', name: 'Chores' }, writer)),
    ).toMatchObject({ status: 422, code: 'unknown_model_pack', message: NO_SUCH_PACK.replace("'bugs'", "'chores'") });
    expect(await storage.get(scope, 'chores')).toBeNull();
  });

  it('keeps saving a board whose phase moved to another agent after its pack was deleted', async () => {
    const { writes, writer, scope, boards, updateProject } = await setup({
      agents: async () => [{ id: 'support-agent', name: 'Support' }],
    });
    await updateProject({ modelPackSet: { modelPacks: [strong], defaultModelPackId: strong.id } });
    // The code agent's pack stays stored, ignored, for a switch back.
    const supportBugs = {
      ...bugs,
      phases: bugs.phases.map(phase =>
        phase.key === 'fixing'
          ? {
              ...phase,
              runner: { context: 'work', agentId: 'support-agent', model: { kind: 'pack', packId: cheap.id } },
            }
          : phase,
      ),
    };

    await writes.create(scope, supportBugs, writer);
    expect((await boards.describe(scope)).details.get('bugs')?.problems).toEqual([]);
  });

  it('stores the code agent as the default it is, when a board names it', async () => {
    const { writes, writer, scope, storage } = await setup();
    const named = {
      ...bugs,
      phases: bugs.phases.map(phase =>
        phase.key === 'fixing' ? { ...phase, runner: { context: 'work', agentId: 'code-agent' } } : phase,
      ),
    };
    const fixingRunner = (row: { phases: StoredPhaseInput[] } | null) =>
      row?.phases.find(phase => phase.key === 'fixing')?.runner;

    expect(fixingRunner(await writes.create(scope, named, writer))).toStrictEqual({ context: 'work' });
    expect(fixingRunner(await storage.get(scope, 'bugs'))).toStrictEqual({ context: 'work' });

    // Naming it again is no edit.
    const { key: _key, ...definition } = named;
    expect(await writes.replace(scope, 'bugs', definition, { expectedRevision: 1, writer })).toMatchObject({
      written: false,
    });
  });

  it("runs a skill the project created, and flags the phase once it's deleted", async () => {
    const { writes, writer, scope, boards, skillOverrides } = await setup();
    const notes = {
      key: 'notes',
      name: 'Release notes',
      phases: [
        { key: 'queued', name: 'Queued', kind: 'resting', nextPhases: ['writing'] },
        {
          key: 'writing',
          name: 'Writing',
          kind: 'working',
          runner: { context: 'writer', skill: 'release-notes' },
          nextPhases: ['done'],
        },
        { key: 'done', name: 'Done', kind: 'terminal' },
      ],
    } satisfies { key: string; name: string; phases: StoredPhaseInput[] };
    const skill = { orgId: scope.orgId, projectId: scope.factoryProjectId, skillName: 'release-notes' };

    expect(await refusal(() => writes.create(scope, notes, writer))).toMatchObject({
      status: 422,
      code: 'unknown_skill',
    });

    await skillOverrides.create({
      ...skill,
      content: '---\nname: release-notes\ndescription: Write release notes\n---\n\n# Notes\n',
      updatedBy: 'admin',
    });
    await writes.create(scope, notes, writer);
    expect((await boards.describe(scope)).details.get('notes')?.problems).toEqual([]);

    // Another project has no such skill.
    const other = { orgId: scope.orgId, factoryProjectId: randomUUID() };
    expect(await boards.projectSkillNames(other)).toEqual(new Set());

    await skillOverrides.delete(skill);
    expect((await boards.describe(scope)).details.get('notes')?.problems).toEqual([
      expect.stringContaining("runs skill 'release-notes', but no such skill exists"),
    ]);
  });

  it("fails a write with the storage error, not unknown_skill, when the project's skills can't be read", async () => {
    const { writes, writer, scope, skillOverrides, storage } = await setup();
    vi.spyOn(skillOverrides, 'list').mockRejectedValueOnce(new Error('connection reset'));
    await expect(writes.create(scope, bugs, writer)).rejects.toThrow('connection reset');
    expect(await storage.get(scope, 'bugs')).toBeNull();
  });

  it("flags a created skill as missing only while the project's skills can't be read", async () => {
    const { writes, writer, scope, boards, skillOverrides } = await setup();
    const project = { orgId: scope.orgId, projectId: scope.factoryProjectId };
    const create = (skillName: string) =>
      skillOverrides.create({
        ...project,
        skillName,
        content: `---\nname: ${skillName}\ndescription: A skill\n---\n\n# ${skillName}\n`,
        updatedBy: 'admin',
      });
    await create('release-notes');
    const runsNotes = {
      ...bugs,
      phases: bugs.phases.map(phase =>
        phase.key === 'fixing' ? { ...phase, runner: { context: 'work', skill: 'release-notes' } } : phase,
      ),
    };
    await writes.create(scope, runsNotes, writer);
    const problems = async () => (await boards.describe(scope)).details.get('bugs')?.problems;
    expect(await problems()).toEqual([]);

    // Another save moves the revision; the names read after it fails once.
    await create('changelog');
    vi.spyOn(skillOverrides, 'list').mockRejectedValueOnce(new Error('connection reset'));
    expect(await problems()).toEqual([expect.stringContaining("runs skill 'release-notes', but no such skill exists")]);

    // The revision hasn't moved since, but the next load reads the names again.
    expect(await problems()).toEqual([]);
  });

  it('creates a board, serves it at once, and records who did it', async () => {
    const { writes, writer, scope, audits, served } = await setup();
    const row = await writes.create(scope, bugs, writer);
    expect(row).toMatchObject({ key: 'bugs', revision: 1, createdBy: 'admin' });
    expect((await served('bugs'))?.name).toBe('Bugs');
    expect(audits).toEqual([
      {
        action: 'factory.board.created',
        factoryProjectId: scope.factoryProjectId,
        targets: [{ type: 'board', id: 'bugs', name: 'Bugs' }],
      },
    ]);
  });

  it('replaces a board, and writes nothing when it is saved unchanged', async () => {
    const { writes, writer, scope, storage, audits, served } = await setup();
    await writes.create(scope, bugs, writer);
    const { key: _key, ...definition } = bugs;

    const renamed = await writes.replace(
      scope,
      'bugs',
      { ...definition, name: 'Bug fixes' },
      { expectedRevision: 1, writer },
    );
    expect(renamed).toMatchObject({ written: true, row: { revision: 2, name: 'Bug fixes' } });
    expect((await served('bugs'))?.name).toBe('Bug fixes');

    const version = await storage.readVersion(scope);
    const unchanged = await writes.replace(
      scope,
      'bugs',
      { ...definition, name: 'Bug fixes' },
      { expectedRevision: 2, writer },
    );
    expect(unchanged).toMatchObject({ written: false, row: { revision: 2 } });
    expect(await storage.readVersion(scope)).toBe(version);
    expect(audits.map(audit => audit.action)).toEqual(['factory.board.created', 'factory.board.updated']);

    const stale = await refusal(() => writes.replace(scope, 'bugs', definition, { expectedRevision: 1, writer }));
    expect(stale).toMatchObject({ status: 409, code: 'revision_mismatch' });
  });

  it("resets an edited Work board to its default, and refuses resetting a project's own board", async () => {
    const { writes, writer, scope, boards, storage, audits } = await setup();
    await boards.describe(scope);
    const { key: _key, ...work } = boardDefinitionOf(workBoard);
    await writes.replace(scope, 'work', { ...work, name: 'Our work' }, { expectedRevision: 1, writer });
    expect(await storage.get(scope, 'work')).toMatchObject({ name: 'Our work', revision: 2 });

    // Reset rewrites the row at the next revision, so a save made before it is stale afterwards.
    const reset = await writes.reset(scope, 'work', { expectedRevision: 2, writer });
    expect(reset).toMatchObject({ name: 'Work', revision: 3 });
    expect(await storage.get(scope, 'work')).toMatchObject({ name: 'Work', revision: 3 });
    const stale = await refusal(() =>
      writes.replace(scope, 'work', { ...work, name: 'Stale' }, { expectedRevision: 2, writer }),
    );
    expect(stale).toMatchObject({ status: 409, code: 'revision_mismatch' });
    expect(audits.at(-1)).toMatchObject({ action: 'factory.board.reset' });

    await writes.create(scope, bugs, writer);
    const own = await refusal(() => writes.reset(scope, 'bugs', { expectedRevision: 1, writer }));
    expect(own).toMatchObject({ status: 409, code: 'not_code_board' });
  });

  it('refuses each write the boards API refuses, with its error code, and stores nothing', async () => {
    const { writes, writer, scope, boards, storage, workItems, audits } = await setup();
    await boards.describe(scope);
    await writes.create(scope, bugs, writer);
    await workItems.upsert({ ...scope, userId: 'admin', input: { title: 'Crash', board: 'bugs', stages: ['fixing'] } });
    const { key: _key, ...definition } = bugs;
    const { key: _work, ...work } = boardDefinitionOf(workBoard);
    const version = await storage.readVersion(scope);

    const refusals = [
      await refusal(() => writes.create(scope, { ...bugs, phases: [] }, writer)),
      await refusal(() =>
        writes.create(
          scope,
          {
            ...bugs,
            key: 'hotfix',
            phases: bugs.phases.map(phase =>
              phase.key === 'fixing' ? { ...phase, runner: { context: 'work', skill: 'no-such-skill' } } : phase,
            ),
          },
          writer,
        ),
      ),
      await refusal(() =>
        writes.replace(
          scope,
          'work',
          {
            ...work,
            phases: work.phases.map(phase =>
              // Runner fields are plain stored fields now; a terminal phase code moves cards to is still locked.
              phase.key === 'done' ? { ...phase, kind: 'resting' as const } : phase,
            ),
          },
          { expectedRevision: 1, writer },
        ),
      ),
      await refusal(() => writes.create(scope, { ...bugs, key: 'work' }, writer)),
      await refusal(() => writes.reset(scope, 'bugs', { expectedRevision: 1, writer })),
      await refusal(() =>
        writes.replace(
          scope,
          'bugs',
          {
            ...definition,
            phases: definition.phases.map(phase =>
              phase.key === 'fixing'
                ? { key: 'fixing', name: 'Fixing', kind: 'resting', nextPhases: ['fixed'] }
                : phase,
            ),
          },
          { expectedRevision: 1, writer },
        ),
      ),
      await refusal(() => writes.remove(scope, 'bugs', { expectedRevision: 1, writer })),
      await refusal(() => writes.remove(scope, 'work', { expectedRevision: 1, writer })),
      await refusal(() => writes.replace(scope, 'missing', definition, { expectedRevision: 1, writer })),
      await refusal(() => writes.create(scope, bugs, writer)),
    ];
    expect(refusals.map(error => [error.status, error.code])).toEqual([
      [422, 'invalid_board'],
      [422, 'unknown_skill'],
      [422, 'code_behaviour'],
      [409, 'code_board'],
      [409, 'not_code_board'],
      [409, 'phase_in_use'],
      [409, 'board_in_use'],
      [409, 'code_board'],
      [404, 'board_not_found'],
      [409, 'board_exists'],
    ]);
    expect(refusals[2]!.body.conflicts).toEqual(['Phase "done" must stay terminal; its code behaviour depends on it.']);
    expect(await storage.readVersion(scope)).toBe(version);
    expect(audits.map(audit => audit.action)).toEqual(['factory.board.created']);
  });

  it("drops an icon the app's next definition leaves out, which a replace from the API would keep", async () => {
    const { writes, writer, scope, storage } = await setup();
    const flagged = { ...bugs, icon: { name: 'bug', hue: 24 } };
    expect(await writes.upsert(scope, flagged, writer)).toBe('inserted');

    expect(await writes.upsert(scope, bugs, writer)).toBe('updated');
    expect((await storage.get(scope, 'bugs'))!.icon).toBeNull();
  });

  it('writes a board under the key `review` like any other key', async () => {
    const { writes, writer, scope, storage, served } = await setup();
    await served('work');
    const { key: _key, ...definition } = bugs;
    const review = { ...bugs, key: 'review' };

    expect(writes.validate(review).key).toBe('review');
    expect(await writes.upsert(scope, review, writer)).toBe('inserted');
    expect((await served('review'))!.name).toBe('Bugs');
    expect((await refusal(() => writes.create(scope, review, writer))).body).toEqual({
      error: 'board_exists',
      message: 'Board "review" already exists in this project.',
    });
    await writes.replace(scope, 'review', { ...definition, name: 'Reviews' }, { expectedRevision: 1, writer });
    expect((await served('review'))!.name).toBe('Reviews');
    expect((await refusal(() => writes.reset(scope, 'review', { expectedRevision: 2, writer }))).code).toBe(
      'not_code_board',
    );
    await writes.remove(scope, 'review', { expectedRevision: 2, writer });
    expect(await storage.get(scope, 'review')).toBeNull();
    expect(await served('review')).toBeUndefined();
  });

  it('leaves the seed the retired Review board left alone when an app upserts the same definition, and takes it over when the definition differs', async () => {
    const { writes, writer, scope, storage, workItems, served } = await setup();
    await served('work');
    const seed = boardDefinitionOf(reviewBoard);
    await storage.insertIfMissing(scope, seed, 'factory');
    const pullRequest = (id: number) => ({
      title: `PR ${id}`,
      board: 'review',
      stages: ['review'],
      externalSource: { integrationId: 'github', type: 'pull-request' as const, externalId: `github-pr:${id}` },
    });
    const open = (await workItems.upsert({ ...scope, userId: 'admin', input: pullRequest(17) })).item;
    const finished = (await workItems.upsert({ ...scope, userId: 'admin', input: pullRequest(18) })).item;
    await workItems.update({ orgId: scope.orgId, id: finished.id, userId: 'admin', patch: { stages: ['done'] } });
    const cards = async () =>
      Object.fromEntries((await workItems.listShared(scope)).map(item => [item.id, boardForWorkItem(item)]));

    expect(await writes.upsert(scope, seed, writer)).toBe('unchanged');
    const row = (await storage.get(scope, 'review'))!;
    expect(isUntouchedReviewSeed(row)).toBe(true);
    expect(isAppBoard(row.createdBy)).toBe(false);
    expect(await cards()).toEqual({ [open.id]: 'review', [finished.id]: 'review' });

    const appReview = { ...seed, name: 'Code review' };
    expect((await refusal(() => writes.upsert(scope, appReview, writer))).code).toBe('board_in_use');
    expect(isUntouchedReviewSeed((await storage.get(scope, 'review'))!)).toBe(true);
    await workItems.update({ orgId: scope.orgId, id: open.id, userId: 'admin', patch: { stages: ['done'] } });

    expect(await writes.upsert(scope, appReview, writer)).toBe('updated');
    const taken = (await storage.get(scope, 'review'))!;
    expect(isAppBoard(taken.createdBy)).toBe(true);
    expect(await cards()).toEqual({ [open.id]: 'work', [finished.id]: 'work' });
  });

  it("resets Work to Factory's definition without the app mark when the app registers its Work during the reset", async () => {
    const { writes, writer, scope, storage, workItems, boards, served } = await setup();
    await served('work');
    const work = (await storage.get(scope, 'work'))!;
    const parked: StoredPhaseInput = { key: 'parked', name: 'Parked', kind: 'resting' };
    const phases = [...work.phases.map(({ position: _position, ...phase }) => phase), parked];
    await writes.replace(scope, 'work', { name: work.name, phases }, { expectedRevision: work.revision, writer });
    // Reset reads the cards on the phase it drops; the app registers its Work meanwhile.
    const listShared = workItems.listShared.bind(workItems);
    vi.spyOn(workItems, 'listShared').mockImplementation(async (...args) => {
      boards.rememberBoardForAllProjects({ ...boardDefinitionOf(workBoard), name: 'Ship work' });
      return listShared(...args);
    });

    const reset = await writes.reset(scope, 'work', { expectedRevision: work.revision + 1, writer });

    expect(workItems.listShared).toHaveBeenCalled();
    expect(reset.name).toBe(workBoard.name);
    expect(isAppBoard(reset.createdBy)).toBe(false);
  });

  it('deletes a board no card sits on', async () => {
    const { writes, writer, scope, audits, served } = await setup();
    await writes.create(scope, bugs, writer);
    await writes.remove(scope, 'bugs', { expectedRevision: 1, writer });
    expect(await served('bugs')).toBeUndefined();
    expect(audits.at(-1)).toMatchObject({ action: 'factory.board.deleted' });
  });
});
