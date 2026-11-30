import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LibSQLFactoryStorage } from '@mastra/libsql';
import { PgFactoryStorage } from '@mastra/pg';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { projectSkillNamesOf } from '../skills/catalog.js';
import type { EmitAuditInput } from '../storage/domains/audit/domain.js';
import { StoredBoardsStorage } from '../storage/domains/boards/base.js';
import type { StoredPhaseInput } from '../storage/domains/boards/base.js';
import { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import { SkillOverridesStorage } from '../storage/domains/skill-overrides/base.js';
import { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import type { BoardAgent } from './board-agents.js';
import { BoardWriteError, BoardWrites } from './board-writes.js';
import type { BoardWriter } from './board-writes.js';
import { defineBoard } from './define-board.js';
import { ProjectBoardCache } from './project-boards.js';
import { createBoardRegistry } from './registry.js';
import type { InstalledBoard } from './registry.js';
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
  async function setup(host: { agents?: readonly BoardAgent[]; codeBoards?: readonly InstalledBoard[] } = {}) {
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
    const cache = (agents?: readonly BoardAgent[]) =>
      new ProjectBoardCache({
        codeRegistry: createBoardRegistry({ boards: host.codeBoards ?? [] }),
        storage,
        projects,
        projectSkills: projectSkillNamesOf(skillOverrides),
        ...(agents ? { agents } : {}),
        recheckMs: 0,
        warn: () => {},
      });
    const boards = cache(host.agents);
    const audits: EmitAuditInput[] = [];
    const writer: BoardWriter = { id: 'admin', audit: async input => void audits.push(input) };
    const writes = new BoardWrites({ storage, boards, workItems });
    const served = async (key: string) => (await boards.describe(scope)).registry.get(key);
    return { storage, workItems, skillOverrides, scope, boards, cache, writes, writer, audits, served };
  }

  const supportBugs = {
    ...bugs,
    phases: bugs.phases.map(phase =>
      phase.key === 'fixing' ? { ...phase, runner: { context: 'work', agentId: 'support-agent' } } : phase,
    ),
  };
  const UNDECLARED =
    "Board 'bugs' phase 'fixing' runs on agent 'support-agent', but the host declares no such agent. Pass it in MastraFactory({ agents }).";

  it('refuses a board that names an agent the host did not declare, on create and on edit', async () => {
    const { writes, writer, scope, storage } = await setup();

    const created = await refusal(() => writes.create(scope, supportBugs, writer));
    expect(created).toMatchObject({ status: 422, code: 'unknown_agent', message: UNDECLARED });
    expect(await storage.get(scope, 'bugs')).toBeNull();

    await writes.create(scope, bugs, writer);
    const { key: _key, ...definition } = supportBugs;
    expect(
      await refusal(() => writes.replace(scope, 'bugs', definition, { expectedRevision: 1, writer })),
    ).toMatchObject({ status: 422, code: 'unknown_agent' });
    expect((await storage.get(scope, 'bugs'))?.revision).toBe(1);
  });

  it('stores a board that names a declared agent, and flags it once the host stops declaring the agent', async () => {
    const { writes, writer, scope, served, boards, cache } = await setup({ agents: [{ id: 'support-agent' }] });

    await writes.create(scope, supportBugs, writer);
    expect((await served('bugs'))?.phases.fixing?.runner?.agentId).toBe('support-agent');
    expect((await boards.describe(scope)).details.get('bugs')?.problems).toEqual([]);

    // The same project served by a host that declares no agents: the board loads, with the problem on it.
    const undeclared = await cache().describe(scope);
    expect(undeclared.registry.get('bugs')?.phases.fixing?.runner?.agentId).toBe('support-agent');
    expect(undeclared.details.get('bugs')?.problems).toEqual([UNDECLARED]);
  });

  it('flags a code board that names an agent the host did not declare', async () => {
    const triage = defineBoard({
      id: 'triage',
      name: 'Triage',
      initialPhase: 'inbox',
      phases: {
        inbox: { name: 'Inbox', kind: 'resting', nextPhases: ['sorting'] },
        sorting: { name: 'Sorting', kind: 'working', runner: { agentId: 'support-agent' }, nextPhases: ['inbox'] },
      },
    });
    const problem =
      "Board 'triage' phase 'sorting' runs on agent 'support-agent', but the host declares no such agent. Pass it in MastraFactory({ agents }).";

    const undeclared = await setup({ codeBoards: [triage] });
    expect((await undeclared.boards.describe(undeclared.scope)).details.get('triage')?.problems).toEqual([problem]);

    const declared = await setup({ codeBoards: [triage], agents: [{ id: 'support-agent' }] });
    expect((await declared.boards.describe(declared.scope)).details.get('triage')?.problems).toEqual([]);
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

  it('deletes a board no card sits on', async () => {
    const { writes, writer, scope, audits, served } = await setup();
    await writes.create(scope, bugs, writer);
    await writes.remove(scope, 'bugs', { expectedRevision: 1, writer });
    expect(await served('bugs')).toBeUndefined();
    expect(audits.at(-1)).toMatchObject({ action: 'factory.board.deleted' });
  });
});
