import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LibSQLFactoryStorage } from '@mastra/libsql';
import { PgFactoryStorage } from '@mastra/pg';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { StoredBoardsStorage } from '../storage/domains/boards/base.js';
import type { StoredBoardInput, StoredBoardScope, StoredPhaseInput } from '../storage/domains/boards/base.js';
import { defineBoard } from './define-board.js';
import { ProjectBoardCache } from './project-boards.js';
import { boardRegistryOf, createBoardRegistry } from './registry.js';
import { boardDefinitionOf, compileStoredBoard } from './stored-board.js';
import {
  BOARD_MIGRATIONS,
  WORK_PHASE_ICONS_MIGRATION,
  WORK_PHASE_RUNNERS_MIGRATION,
  WORK_REVIEW_TOOLS_MIGRATION,
  withReviewOutcomes,
  workSeedWithSelfReview,
  WORK_BUILD_HAND_OFF_MIGRATION,
} from './work-migrations.js';
import { workSeedWithTriage } from './work-seeds.js';
import { workBoard } from './work.js';

const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;

/** The Work board Factory stored in projects before phases had runners (#29317). */
const OLD_WORK: StoredBoardInput = {
  key: 'work',
  name: 'Work',
  phases: [
    {
      key: 'intake',
      name: 'Intake',
      kind: 'resting',
      nextPhases: ['triage', 'planning', 'pr-review', 'done', 'canceled'],
    },
    {
      key: 'triage',
      name: 'Triage',
      kind: 'working',
      nextPhases: ['intake', 'planning', 'done', 'canceled'],
      runner: { context: 'triage' },
    },
    {
      key: 'planning',
      name: 'Planning',
      kind: 'working',
      nextPhases: ['execute', 'triage', 'intake', 'done', 'canceled'],
      runner: { context: 'work' },
      exitTool: { id: 'submit_plan', autoApprove: false },
    },
    {
      key: 'execute',
      name: 'Building',
      kind: 'working',
      nextPhases: ['review', 'planning', 'done', 'canceled'],
      runner: { context: 'work' },
    },
    {
      key: 'review',
      name: 'Review',
      kind: 'working',
      nextPhases: ['execute', 'intake', 'done', 'canceled'],
      runner: { context: 'work' },
    },
    {
      key: 'pr-review',
      name: 'PR review',
      kind: 'working',
      nextPhases: ['intake', 'done', 'canceled'],
      runner: { context: 'work' },
    },
    { key: 'done', name: 'Done', kind: 'terminal', nextPhases: ['pr-review'] },
    { key: 'canceled', name: 'Canceled', kind: 'terminal', nextPhases: ['intake', 'pr-review'] },
  ],
};

/**
 * What the migration fills from: Work as it was while it had its self-review phase, which every
 * row holding the old seed still has. Today's seed dropped that phase.
 */
const SEED = workSeedWithSelfReview();

function seedPhase(key: string): StoredPhaseInput {
  return SEED.phases.find(phase => phase.key === key)!;
}

/** The fields the migration fills, as a stored phase reads them back. */
function fieldsOf(phase: Partial<StoredPhaseInput>) {
  return {
    runner: phase.runner ?? null,
    exitTool: phase.exitTool ?? null,
    tools: phase.tools?.length ? phase.tools : null,
    autoStart: phase.autoStart ?? false,
    autoStartWhen: phase.autoStartWhen ?? null,
    nextPhases: phase.nextPhases ?? null,
  };
}

function editPhase(board: StoredBoardInput, key: string, edit: Partial<StoredPhaseInput>): StoredBoardInput {
  return { ...board, phases: board.phases.map(phase => (phase.key === key ? { ...phase, ...edit } : phase)) };
}

describe.each(['libsql', ...(postgresUrl ? ['postgres'] : [])])('Work phase runners migration on %s', backend => {
  async function client(url: string) {
    const storage =
      backend === 'postgres'
        ? new PgFactoryStorage({ id: `work-migrations-${randomUUID()}`, connectionString: postgresUrl! })
        : new LibSQLFactoryStorage({ id: `work-migrations-${randomUUID()}`, url });
    const boards = storage.registerDomain(new StoredBoardsStorage());
    await storage.init();
    onTestFinished(() => storage.close());
    return boards;
  }

  /** A project whose Work row Factory stored before phases had runners; `edit` is what a person changed since. */
  async function setup(edit?: (board: StoredBoardInput) => StoredBoardInput) {
    let url = ':memory:';
    if (backend === 'libsql') {
      const dir = mkdtempSync(join(tmpdir(), 'factory-work-migrations-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      url = `file:${join(dir, 'boards.db')}`;
    }
    const boards = await client(url);
    // The Postgres database is shared across runs, so every test gets its own org.
    const scope: StoredBoardScope = { orgId: `org-${randomUUID()}`, factoryProjectId: 'project-1' };
    await boards.seedBoards(scope, [OLD_WORK]);
    if (edit) {
      const { key: _key, ...edited } = edit(OLD_WORK);
      await boards.replace(scope, 'work', edited, { expectedRevision: 1, actor: 'user-1' });
    }
    return { boards, scope, secondClient: () => client(url) };
  }

  /** What a release with phase runners does on a project's first load: seed, then migrate. */
  async function firstLoad(boards: StoredBoardsStorage, scope: StoredBoardScope) {
    const cache = new ProjectBoardCache({ codeRegistry: createBoardRegistry(), storage: boards, warn: () => {} });
    return cache.load(scope);
  }

  async function phase(boards: StoredBoardsStorage, scope: StoredBoardScope, key: string) {
    return (await boards.get(scope, 'work'))!.phases.find(candidate => candidate.key === key)!;
  }

  it("gives a Work row still holding the old seed the new seed's runners, exit tool, tools and automatic start", async () => {
    const { boards, scope } = await setup();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());

    const registry = await firstLoad(boards, scope);

    const row = (await boards.get(scope, 'work'))!;
    // One write for the runners, one for the outcomes the phases' sessions report, one for the
    // outcomes its self-review ends with, one for the review tools its Review grants, one for the icons,
    // one for the review Review ends with.
    expect(row).toMatchObject({ revision: 7, updatedBy: 'factory' });
    // Its review phases then end with outcomes instead of the retired tools, and Review grants the
    // review tools in their place and ends with the review it publishes.
    const reviewed = withReviewOutcomes(SEED.phases)!.map(phase =>
      phase.key === 'pr-review'
        ? {
            ...phase,
            tools: ['source_control_review_change_request', 'source_control_request_reviewers'],
            exitTool: { id: 'source_control_review_change_request' },
          }
        : phase,
    );
    for (const stored of row.phases) {
      const seeded = reviewed.find(phase => phase.key === stored.key)!;
      expect({ key: stored.key, ...fieldsOf(stored) }).toEqual({ key: stored.key, ...fieldsOf(seeded) });
    }
    expect(row.phases.find(phase => phase.key === 'pr-review')?.outcomes).toEqual([
      expect.objectContaining({ key: 'approve', to: 'pr-review' }),
      expect.objectContaining({ key: 'request-changes', to: 'execute' }),
      { key: 'author-changes', label: 'Changes requested from the author', to: 'pr-review' },
    ]);
    expect(registry.get('work')!.phases.execute).toMatchObject({
      runner: { skill: 'factory-build', context: 'work', goal: { maxRuns: 20 } },
    });
    // Work's seed has no self-review phase any more; a row stored before still has one, and runs it.
    expect(registry.get('work')!.phases.execute!.nextPhases).toContain('review');
    expect(registry.get('work')!.phases.review).toMatchObject({
      kind: 'working',
      runner: { skill: 'factory-self-review', context: 'review' },
    });
    expect(registry.get('work')!.phases.review!.outcomes?.map(outcome => outcome.key)).toEqual([
      'approve',
      'request-changes',
      'park',
    ]);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]![0]).toContain('triage.runner');
  });

  it('keeps the Triage instructions and Planning name a person edited, and fills the fields they did not', async () => {
    const { boards, scope } = await setup(board =>
      editPhase(
        editPhase(board, 'triage', { runner: { context: 'triage', instructions: 'Label it first.' } }),
        'planning',
        {
          name: 'Plan it',
        },
      ),
    );

    await firstLoad(boards, scope);

    expect((await boards.get(scope, 'work'))!.revision).toBe(8);
    const triage = await phase(boards, scope, 'triage');
    // The instructions stay; the skill the phase needs to start anything is still filled.
    expect(triage.runner).toEqual({ skill: 'factory-triage', context: 'triage', instructions: 'Label it first.' });
    const planning = await phase(boards, scope, 'planning');
    expect(planning.name).toBe('Plan it');
    expect(fieldsOf(planning)).toEqual(fieldsOf(seedPhase('planning')));
    expect(planning.exitTool).toEqual({ id: 'submit_plan', autoApprove: false, approved: 'advance' });
  });

  it("keeps a Review runner context a person changed, and leaves the tools and automatic start that serve the seed's skill", async () => {
    const { boards, scope } = await setup(board => editPhase(board, 'review', { runner: { context: 'qa' } }));

    await firstLoad(boards, scope);

    const review = await phase(boards, scope, 'review');
    // The context a person chose stays; the skill the phase needs to start anything is filled.
    expect(review.runner).toEqual({ skill: 'factory-self-review', context: 'qa' });
    // No verdict tool or automatic start for a runner that is not the self-review skill.
    expect(fieldsOf(review)).toMatchObject({ tools: null, autoStart: false, autoStartWhen: null });
    expect(fieldsOf(review).nextPhases).toEqual(fieldsOf(seedPhase('review')).nextPhases);
  });

  it('gives a Building runner a person only wrote instructions for the skill and goal, keeping the instructions', async () => {
    const { boards, scope } = await setup(board =>
      editPhase(board, 'execute', { runner: { context: 'work', instructions: 'Run the e2e suite too.' } }),
    );

    await firstLoad(boards, scope);

    const building = await phase(boards, scope, 'execute');
    expect(building.runner).toEqual({ ...seedPhase('execute').runner, instructions: 'Run the e2e suite too.' });
    expect(building.runner?.goal?.maxRuns).toBe(20);
  });

  it('starts the Building skill without its goal when a person narrowed its moves, so no goal is judged that cannot be met', async () => {
    const { boards, scope } = await setup(board =>
      editPhase(board, 'execute', { nextPhases: ['review', 'done', 'canceled'] }),
    );

    await firstLoad(boards, scope);

    const building = await phase(boards, scope, 'execute');
    expect(building.runner).toEqual({ skill: 'factory-build', context: 'work' });
    expect(building.nextPhases).toEqual(['review', 'done', 'canceled']);
    expect((await phase(boards, scope, 'planning')).runner).toEqual(seedPhase('planning').runner);
  });

  it("leaves an app's own board under Work's key alone, even where it holds Work's old values", async () => {
    const { boards, scope } = await setup();
    const appWork = defineBoard({
      id: 'work',
      name: 'Work',
      initialPhase: 'intake',
      phases: {
        intake: { name: 'Intake', kind: 'resting', nextPhases: ['done'] },
        done: { name: 'Done', kind: 'terminal', nextPhases: ['intake'] },
      },
    });
    const cache = new ProjectBoardCache({
      codeRegistry: boardRegistryOf([appWork]),
      storage: boards,
      warn: () => {},
    });

    await cache.load(scope);

    expect((await boards.get(scope, 'work'))!.revision).toBe(1);
    expect((await phase(boards, scope, 'triage')).runner).toEqual({ context: 'triage' });
  });

  it('changes nothing the second time, neither the row nor its revision nor the version', async () => {
    const { boards, scope } = await setup();
    await firstLoad(boards, scope);
    const row = await boards.get(scope, 'work');
    const version = await boards.readVersion(scope);

    expect(await boards.applyBoardMigrations(scope, BOARD_MIGRATIONS)).toEqual([]);
    await firstLoad(boards, scope);

    expect(await boards.get(scope, 'work')).toEqual(row);
    expect(row!.revision).toBe(7);
    expect(await boards.readVersion(scope)).toBe(version);
  });

  it('never touches a row a person set back to the old values after the migration ran', async () => {
    const { boards, scope } = await setup();
    await firstLoad(boards, scope);
    const { key: _key, ...reverted } = OLD_WORK;
    await boards.replace(scope, 'work', reverted, { expectedRevision: 7, actor: 'user-1' });

    expect(await boards.applyBoardMigrations(scope, BOARD_MIGRATIONS)).toEqual([]);
    await firstLoad(boards, scope);

    const row = (await boards.get(scope, 'work'))!;
    expect(row).toMatchObject({ revision: 8, updatedBy: 'user-1' });
    expect((await phase(boards, scope, 'planning')).outcomes).toBeNull();
    expect((await phase(boards, scope, 'triage')).runner).toEqual({ context: 'triage' });
  });

  it('is a no-op for a project without a Work row, and records itself so a later Work row is left alone', async () => {
    const { boards, scope } = await setup();
    await boards.delete(scope, 'work', { expectedRevision: 1 });

    expect(await boards.applyBoardMigrations(scope, [WORK_PHASE_RUNNERS_MIGRATION])).toEqual([]);
    expect(await boards.list(scope)).toEqual([]);

    await boards.insertIfMissing(scope, OLD_WORK, 'user-1');
    expect(await boards.applyBoardMigrations(scope, [WORK_PHASE_RUNNERS_MIGRATION])).toEqual([]);
    expect((await phase(boards, scope, 'triage')).runner).toEqual({ context: 'triage' });
  });

  it('applies once when replicas load the project for the first time at once', async () => {
    const { boards, scope, secondClient } = await setup();
    const other = await secondClient();

    const results = await Promise.all([
      boards.applyBoardMigrations(scope, [WORK_PHASE_RUNNERS_MIGRATION]),
      other.applyBoardMigrations(scope, [WORK_PHASE_RUNNERS_MIGRATION]),
      boards.applyBoardMigrations(scope, [WORK_PHASE_RUNNERS_MIGRATION]),
      other.applyBoardMigrations(scope, [WORK_PHASE_RUNNERS_MIGRATION]),
    ]);

    expect(results.filter(changed => changed.length > 0)).toHaveLength(1);
    expect((await boards.get(scope, 'work'))!.revision).toBe(2);
  });

  it('lets a person edit a board while another replica rewrites it on load', async () => {
    for (let round = 0; round < 5; round++) {
      const { boards, scope, secondClient } = await setup();
      const other = await secondClient();
      const { key: _key, ...old } = OLD_WORK;

      const [edit, load] = await Promise.allSettled([
        boards.replace(scope, 'work', { ...old, name: 'Edited' }, { expectedRevision: 1, actor: 'user-1' }),
        other.applyBoardMigrations(scope, [WORK_PHASE_RUNNERS_MIGRATION]),
      ]);

      // Whichever wrote first wins; the other loses on the revision or retries, never on a lock cycle.
      expect(load, `round ${round}`).toMatchObject({ status: 'fulfilled' });
      if (edit.status === 'rejected') expect(String(edit.reason), `round ${round}`).not.toMatch(/deadlock/);
    }
  });

  it("keeps Planning's moves a person narrowed, and still starts the planning skill", async () => {
    const { boards, scope } = await setup(board =>
      editPhase(board, 'planning', { nextPhases: ['triage', 'intake', 'done', 'canceled'] }),
    );

    await boards.applyBoardMigrations(scope, [WORK_PHASE_RUNNERS_MIGRATION]);

    const planning = await phase(boards, scope, 'planning');
    expect(planning.nextPhases).toEqual(['triage', 'intake', 'done', 'canceled']);
    expect(planning.exitTool).toEqual({ id: 'submit_plan', autoApprove: false, approved: 'advance' });
    expect(planning.runner).toEqual(seedPhase('planning').runner);
  });

  it('records itself on a fresh project seeded with the new Work board without rewriting it', async () => {
    const { boards } = await setup();
    const scope: StoredBoardScope = { orgId: `org-${randomUUID()}`, factoryProjectId: 'fresh' };

    await firstLoad(boards, scope);

    const fresh = (await boards.get(scope, 'work'))!;
    expect(fresh.revision).toBe(1);
    // A new project's Work has no self-review phase: Building hands its change request to Review.
    expect(fresh.phases.map(stored => stored.key)).toEqual([
      'intake',
      'triage',
      'planning',
      'execute',
      'pr-review',
      'done',
      'canceled',
    ]);
    expect(fresh.phases.find(stored => stored.key === 'execute')!.nextPhases).toEqual([
      'pr-review',
      'planning',
      'done',
      'canceled',
    ]);
    expect(fresh.phases.find(stored => stored.key === 'pr-review')!.name).toBe('Review');
    // Recorded: old values written now stay, as on any project the migration already ran on.
    const { key: _key, ...old } = OLD_WORK;
    await boards.replace(scope, 'work', old, { expectedRevision: 1, actor: 'user-1' });
    expect(await boards.applyBoardMigrations(scope, [WORK_PHASE_RUNNERS_MIGRATION])).toEqual([]);
    expect((await phase(boards, scope, 'triage')).runner).toEqual({ context: 'triage' });
  });

  describe('icons', () => {
    const icons = async (boards: StoredBoardsStorage, scope: StoredBoardScope) =>
      Object.fromEntries((await boards.get(scope, 'work'))!.phases.map(stored => [stored.key, stored.icon]));

    it('gives each phase of a Work row stored before icons the icon it was drawn with', async () => {
      const { boards, scope } = await setup();

      const applied = await boards.applyBoardMigrations(scope, [WORK_PHASE_ICONS_MIGRATION]);

      expect(applied).toEqual([
        {
          key: 'work-phase-icons-v1',
          boardKey: 'work',
          filled: OLD_WORK.phases.map(stored => `${stored.key}.icon`),
        },
      ]);
      expect(await icons(boards, scope)).toEqual({
        intake: { name: 'circle-arrow' },
        triage: { name: 'burst', hue: 44 },
        planning: { name: 'progress-quarter', hue: 181 },
        execute: { name: 'progress-half', hue: 256 },
        review: { name: 'merge-request', hue: 154 },
        'pr-review': { name: 'merge-request', hue: 154 },
        done: { name: 'circle-check', hue: 294 },
        canceled: { name: 'circle-x', hue: 24 },
      });
      expect(await boards.get(scope, 'work')).toMatchObject({ revision: 2, updatedBy: 'factory' });
    });

    it('keeps an icon a person picked, and leaves a phase the project added or re-keyed to its kind default', async () => {
      const { boards, scope } = await setup(board => ({
        ...board,
        phases: [
          ...board.phases.map(stored => {
            if (stored.key === 'planning') return { ...stored, icon: { name: 'rocket', hue: 356 } };
            if (stored.key === 'execute') return { ...stored, key: 'build' };
            return stored;
          }),
          { key: 'qa', name: 'QA', kind: 'resting' as const },
        ].map(stored => ({
          ...stored,
          nextPhases: stored.nextPhases?.map(next => (next === 'execute' ? 'build' : next)),
        })),
      }));

      await boards.applyBoardMigrations(scope, [WORK_PHASE_ICONS_MIGRATION]);

      const after = await icons(boards, scope);
      expect(after.planning).toEqual({ name: 'rocket', hue: 356 });
      expect(after.build).toBeNull();
      expect(after.qa).toBeNull();
      expect(after.triage).toEqual({ name: 'burst', hue: 44 });
    });

    it('runs once: an icon a person cleared afterwards stays cleared', async () => {
      const { boards, scope } = await setup();
      await boards.applyBoardMigrations(scope, [WORK_PHASE_ICONS_MIGRATION]);
      const migrated = (await boards.get(scope, 'work'))!;
      const { key: _key, ...row } = OLD_WORK;
      await boards.replace(scope, 'work', row, { expectedRevision: migrated.revision, actor: 'user-1' });

      expect(await boards.applyBoardMigrations(scope, [WORK_PHASE_ICONS_MIGRATION])).toEqual([]);
      await firstLoad(boards, scope);

      expect((await phase(boards, scope, 'triage')).icon).toBeNull();
    });

    it("leaves an app's own board under Work's key without icons", async () => {
      const { boards, scope } = await setup();
      const appWork = defineBoard({
        id: 'work',
        name: 'Work',
        initialPhase: 'intake',
        phases: {
          intake: { name: 'Intake', kind: 'resting', nextPhases: ['done'] },
          done: { name: 'Done', kind: 'terminal', nextPhases: ['intake'] },
        },
      });

      await new ProjectBoardCache({ codeRegistry: boardRegistryOf([appWork]), storage: boards, warn: () => {} }).load(
        scope,
      );

      expect(Object.values(await icons(boards, scope)).every(icon => icon === null)).toBe(true);
    });
  });
});

describe('review outcomes migration', () => {
  const phaseOf = (phases: readonly StoredPhaseInput[] | undefined, key: string) =>
    phases?.find(phase => phase.key === key);

  it("ends an older Work's self-review with factory_self_review, and lets it alone open the change request", () => {
    const phases = withReviewOutcomes(SEED.phases);

    // Approval keeps the card until the pull request intake rule sees its change request.
    expect(phaseOf(phases, 'review')?.outcomes).toEqual([
      { key: 'approve', label: 'Approved', to: 'review' },
      { key: 'request-changes', label: 'Changes requested', to: 'execute' },
      { key: 'park', label: 'Needs a person', to: 'intake' },
    ]);
    expect(phaseOf(phases, 'review')).toMatchObject({
      tools: ['source_control_create_change_request'],
      // factory_self_review names the outcome it reports, so nothing maps its approval or refusal.
      exitTool: { id: 'factory_self_review', autoApprove: true },
    });
    expect(phaseOf(phases, 'execute')?.tools).toBeUndefined();
    // Pull request review keeps the card on approval and sends requested changes back to Building.
    expect(phaseOf(phases, 'pr-review')?.outcomes).toEqual([
      { key: 'approve', label: 'Approved', to: 'pr-review' },
      { key: 'request-changes', label: 'Changes requested', to: 'execute' },
    ]);
    // No phase keeps the retired tools, and every other phase is left as it was.
    expect(phases?.filter(phase => phase.tools !== undefined).map(phase => phase.key)).toEqual(['review']);
    for (const key of ['intake', 'triage', 'done', 'canceled']) {
      expect(phaseOf(phases, key), key).toEqual(phaseOf(SEED.phases, key));
    }
  });

  it("names a custom board's own phases, and changes nothing the second time", () => {
    const ship: StoredPhaseInput[] = [
      { key: 'inbox', name: 'Inbox', kind: 'resting', nextPhases: ['build'] },
      { key: 'build', name: 'Build', kind: 'working', runner: { context: 'work' }, nextPhases: ['check'] },
      {
        key: 'check',
        name: 'Check',
        kind: 'working',
        runner: { skill: 'factory-self-review', context: 'review' },
        tools: ['factory_record_review_verdict'],
        nextPhases: ['build', 'pr', 'inbox'],
      },
      {
        key: 'pr',
        name: 'Pull request',
        kind: 'working',
        runner: { skill: 'factory-review', context: 'review' },
        tools: ['factory_review_source', 'factory_record_review_verdict'],
        nextPhases: ['build', 'shipped'],
      },
      { key: 'shipped', name: 'Shipped', kind: 'terminal' },
    ];

    const migrated = withReviewOutcomes(ship);

    expect(phaseOf(migrated, 'check')?.outcomes).toEqual([
      { key: 'approve', label: 'Approved', to: 'check' },
      { key: 'request-changes', label: 'Changes requested', to: 'build' },
      { key: 'park', label: 'Needs a person', to: 'inbox' },
    ]);
    expect(phaseOf(migrated, 'check')?.tools).toEqual(['source_control_create_change_request']);
    expect(phaseOf(migrated, 'pr')?.tools).toBeUndefined();
    expect(phaseOf(migrated, 'build')?.tools).toBeUndefined();
    expect(withReviewOutcomes(migrated!)).toBeUndefined();
  });

  it('finds the build phase through moves it leaves unset, which allow every other phase', () => {
    const ship: StoredPhaseInput[] = [
      { key: 'inbox', name: 'Inbox', kind: 'resting', nextPhases: ['build'] },
      { key: 'build', name: 'Build', kind: 'working', runner: { context: 'work' } },
      {
        key: 'check',
        name: 'Check',
        kind: 'working',
        runner: { skill: 'factory-self-review', context: 'review' },
        tools: ['factory_record_review_verdict'],
        nextPhases: ['build', 'inbox'],
      },
      { key: 'shipped', name: 'Shipped', kind: 'terminal' },
    ];

    expect(phaseOf(withReviewOutcomes(ship), 'check')?.outcomes).toEqual([
      { key: 'approve', label: 'Approved', to: 'check' },
      { key: 'request-changes', label: 'Changes requested', to: 'build' },
      { key: 'park', label: 'Needs a person', to: 'inbox' },
    ]);
  });

  it('adds only as many review outcomes as the outcome limit leaves room for, so the board still loads', () => {
    const own = Array.from({ length: 19 }, (_, index) => ({ key: `own-${index}`, label: `Own ${index}`, to: 'inbox' }));
    const ship: StoredPhaseInput[] = [
      { key: 'inbox', name: 'Inbox', kind: 'resting', nextPhases: ['build'] },
      { key: 'build', name: 'Build', kind: 'working', runner: { context: 'work' }, nextPhases: ['check'] },
      {
        key: 'check',
        name: 'Check',
        kind: 'working',
        runner: { skill: 'factory-self-review', context: 'review' },
        tools: ['factory_record_review_verdict'],
        outcomes: own,
        nextPhases: ['build', 'inbox'],
      },
      { key: 'shipped', name: 'Shipped', kind: 'terminal' },
    ];

    const migrated = withReviewOutcomes(ship)!;

    expect(phaseOf(migrated, 'check')?.outcomes).toEqual([...own, { key: 'approve', label: 'Approved', to: 'check' }]);
    const board = compileStoredBoard({ key: 'ship', name: 'Ship', phases: migrated });
    const check = board.phases.check;
    expect(check?.kind === 'working' && check.outcomes).toHaveLength(20);
  });

  it('still loads a stored board whose exit tool has no outcome to approve into', () => {
    const ship: StoredPhaseInput[] = [
      { key: 'inbox', name: 'Inbox', kind: 'resting', nextPhases: ['plan'] },
      {
        key: 'plan',
        name: 'Plan',
        kind: 'working',
        runner: { context: 'work' },
        exitTool: { id: 'submit_plan' },
        nextPhases: ['build', 'research', 'inbox'],
      },
      { key: 'build', name: 'Build', kind: 'working', runner: { context: 'work' } },
      { key: 'research', name: 'Research', kind: 'working', runner: { context: 'work' } },
      { key: 'done', name: 'Done', kind: 'terminal' },
    ];

    const migrated = withReviewOutcomes(ship) ?? ship;

    expect(phaseOf(migrated, 'plan')?.exitTool).toEqual({ id: 'submit_plan' });
    const board = compileStoredBoard({ key: 'ship', name: 'Ship', phases: migrated });
    const plan = board.phases.plan;
    expect(plan?.kind === 'working' && plan.exitTool).toEqual({ id: 'submit_plan', autoApprove: false });
  });

  it('keeps outcomes and an exit tool a person already declared, and adds only what is missing', () => {
    const edited = SEED.phases.map(phase =>
      phase.key === 'review'
        ? { ...phase, outcomes: [{ key: 'approve', label: 'Looks good', to: 'pr-review' }] }
        : phase.key === 'execute'
          ? { ...phase, exitTool: { id: 'submit_plan' } }
          : phase,
    );

    const phases = withReviewOutcomes(edited);

    expect(phaseOf(phases, 'review')?.outcomes).toEqual([
      { key: 'approve', label: 'Looks good', to: 'pr-review' },
      { key: 'request-changes', label: 'Changes requested', to: 'execute' },
      { key: 'park', label: 'Needs a person', to: 'intake' },
    ]);
    // Two working phases to approve into: the exit tool stays as the person left it.
    expect(phaseOf(phases, 'execute')).toEqual(phaseOf(edited, 'execute'));
    expect(phaseOf(phases, 'review')?.exitTool).toEqual({ id: 'factory_self_review', autoApprove: true });
  });

  it('lets a self-review with no pull request review after it open the change request, approve keeping the card', () => {
    const phases = withReviewOutcomes([
      { key: 'inbox', name: 'Inbox', kind: 'resting', nextPhases: ['build'] },
      { key: 'build', name: 'Build', kind: 'working', runner: { context: 'work' }, nextPhases: ['check'] },
      {
        key: 'check',
        name: 'Check',
        kind: 'working',
        runner: { skill: 'factory-self-review', context: 'review' },
        tools: ['factory_record_review_verdict'],
        nextPhases: ['build', 'inbox', 'shipped'],
      },
      { key: 'shipped', name: 'Shipped', kind: 'terminal' },
    ]);

    expect(phaseOf(phases, 'check')?.outcomes).toEqual([
      { key: 'approve', label: 'Approved', to: 'check' },
      { key: 'request-changes', label: 'Changes requested', to: 'build' },
      { key: 'park', label: 'Needs a person', to: 'inbox' },
    ]);
    expect(phaseOf(phases, 'check')?.exitTool).toEqual({ id: 'factory_self_review', autoApprove: true });
    expect(phaseOf(phases, 'build')?.tools).toBeUndefined();
  });

  it('writes down the outcome an exit tool left to the default reports when approved', () => {
    const phases = withReviewOutcomes([
      { key: 'todo', name: 'Todo', kind: 'resting', nextPhases: ['spec'] },
      {
        key: 'spec',
        name: 'Spec',
        kind: 'working',
        runner: { context: 'work' },
        exitTool: { id: 'submit_plan' },
        nextPhases: ['make', 'todo'],
      },
      {
        key: 'make',
        name: 'Make',
        kind: 'working',
        runner: { context: 'work' },
        exitTool: { id: 'submit_plan', autoApprove: true },
        outcomes: [
          { key: 'advance', label: 'Made', to: 'done' },
          { key: 'redo', label: 'Redo', to: 'spec' },
        ],
      },
      { key: 'done', name: 'Done', kind: 'terminal' },
    ]);

    expect(phaseOf(phases, 'spec')?.exitTool).toEqual({ id: 'submit_plan', approved: 'make' });
    expect(phaseOf(phases, 'make')?.exitTool).toEqual({ id: 'submit_plan', autoApprove: true, approved: 'advance' });
    expect(withReviewOutcomes(phases!)).toBeUndefined();
  });

  it('gives a board without a self-review phase pull request review outcomes, and no grant', () => {
    const { phases } = workSeedWithSelfReview();
    const migrated = withReviewOutcomes(phases.filter(phase => phase.key !== 'review'));

    expect(phaseOf(migrated, 'pr-review')?.outcomes).toEqual([
      { key: 'approve', label: 'Approved', to: 'pr-review' },
      { key: 'request-changes', label: 'Changes requested', to: 'execute' },
    ]);
    // No phase grants opening change requests, so every phase may, as before.
    expect(migrated?.filter(phase => phase.tools)).toEqual([]);
  });

  it('leaves a review-context phase that never held a review tool with the outcomes it reports', () => {
    const phases: StoredPhaseInput[] = [
      { key: 'inbox', name: 'Inbox', kind: 'resting' },
      { key: 'audit', name: 'Audit', kind: 'working', runner: { context: 'review' }, nextPhases: ['done', 'inbox'] },
      { key: 'done', name: 'Done', kind: 'terminal' },
    ];

    expect(withReviewOutcomes(phases)).toBeUndefined();
  });

  it("leaves a board stored after review tools were retired alone, such as a new project's Work", () => {
    expect(withReviewOutcomes(boardDefinitionOf(workBoard).phases)).toBeUndefined();
  });
});

describe('Work review tools migration', () => {
  const REVIEW_TOOLS = ['source_control_review_change_request', 'source_control_request_reviewers'];

  /** A project whose Work row Factory stored before Review granted the review tools, migrated up to then. */
  async function stored(edit?: (board: StoredBoardInput) => StoredBoardInput) {
    const storage = new LibSQLFactoryStorage({ id: `work-review-tools-${randomUUID()}`, url: ':memory:' });
    const boards = storage.registerDomain(new StoredBoardsStorage());
    await storage.init();
    onTestFinished(() => storage.close());
    const scope: StoredBoardScope = { orgId: `org-${randomUUID()}`, factoryProjectId: 'project-1' };
    const before = editPhase(workSeedWithTriage(), 'pr-review', { tools: null });
    await boards.seedBoards(scope, [edit ? edit(before) : before]);
    await boards.applyBoardMigrations(
      scope,
      BOARD_MIGRATIONS.filter(migration => migration !== WORK_REVIEW_TOOLS_MIGRATION),
    );
    return { boards, scope };
  }

  const toolsOf = async (boards: StoredBoardsStorage, scope: StoredBoardScope, board: string, key: string) =>
    (await boards.get(scope, board))!.phases.find(phase => phase.key === key)!.tools;

  it("grants an older Work's Review the review tools, so the builder can't approve its own change request", async () => {
    const { boards, scope } = await stored();

    expect(await boards.applyBoardMigrations(scope, BOARD_MIGRATIONS)).toEqual([
      { key: 'work-review-tools-v1', boardKey: 'work', filled: ['pr-review.tools'] },
    ]);

    expect(await toolsOf(boards, scope, 'work', 'pr-review')).toEqual(REVIEW_TOOLS);
    expect(await toolsOf(boards, scope, 'work', 'execute')).toEqual([
      'source_control_create_change_request',
      'source_control_hand_off_change_request',
    ]);
    const compiled = compileStoredBoard((await boards.get(scope, 'work'))!);
    expect(compiled.phases['pr-review']).toMatchObject({ tools: REVIEW_TOOLS });
    // Recorded: a person who later clears Review's tools keeps them cleared.
    expect(await boards.applyBoardMigrations(scope, BOARD_MIGRATIONS)).toEqual([]);
  });

  it('keeps the tools a person already granted Review', async () => {
    const { boards, scope } = await stored(board => editPhase(board, 'pr-review', { tools: ['deploy_preview'] }));

    expect(await boards.applyBoardMigrations(scope, BOARD_MIGRATIONS)).toEqual([]);

    expect(await toolsOf(boards, scope, 'work', 'pr-review')).toEqual(['deploy_preview']);
  });

  it("leaves another board's phase named pr-review alone", async () => {
    const { boards, scope } = await stored();
    const { key: _key, ...work } = workSeedWithTriage();
    await boards.seedBoards(scope, [{ ...editPhase({ key: 'delivery', ...work }, 'pr-review', { tools: null }) }]);

    await boards.applyBoardMigrations(scope, BOARD_MIGRATIONS);

    expect(await toolsOf(boards, scope, 'delivery', 'pr-review')).toBeUndefined();
  });

  it("gives a new project's Work the same grant without rewriting it", () => {
    const review = workSeedWithTriage().phases.find(phase => phase.key === 'pr-review');
    expect(review?.tools).toEqual(REVIEW_TOOLS);
  });
});

describe('Work build hand-off migration', () => {
  const HAND_OFF = 'source_control_hand_off_change_request';

  /** A project whose Work row Factory stored before Building granted the hand-off, migrated up to then. */
  async function stored(tools: string[] | null = ['source_control_create_change_request']) {
    const storage = new LibSQLFactoryStorage({ id: `work-build-hand-off-${randomUUID()}`, url: ':memory:' });
    const boards = storage.registerDomain(new StoredBoardsStorage());
    await storage.init();
    onTestFinished(() => storage.close());
    const scope: StoredBoardScope = { orgId: `org-${randomUUID()}`, factoryProjectId: 'project-1' };
    await boards.seedBoards(scope, [workSeedWithTriage()]);
    await boards.applyBoardMigrations(
      scope,
      BOARD_MIGRATIONS.filter(migration => migration !== WORK_BUILD_HAND_OFF_MIGRATION),
    );
    const { key: _key, ...input } = editPhase(workSeedWithTriage(), 'execute', { tools });
    const row = (await boards.get(scope, 'work'))!;
    await boards.replace(scope, 'work', input, { expectedRevision: row.revision, actor: 'test' });
    return { boards, scope };
  }

  const building = async (boards: StoredBoardsStorage, scope: StoredBoardScope) =>
    (await boards.get(scope, 'work'))!.phases.find(phase => phase.key === 'execute')!;

  it("grants an older Work's Building the hand-off beside the create tool, once", async () => {
    const { boards, scope } = await stored();

    expect(await boards.applyBoardMigrations(scope, BOARD_MIGRATIONS)).toEqual([
      { key: 'work-build-hand-off-v1', boardKey: 'work', filled: ['execute.tools'] },
    ]);
    const phase = await building(boards, scope);
    expect(phase.tools).toEqual(['source_control_create_change_request', HAND_OFF]);
    expect(phase.exitTool ?? null).toBeNull();
    expect(await boards.applyBoardMigrations(scope, BOARD_MIGRATIONS)).toEqual([]);
  });

  it('leaves a Building that grants no tools open to every tool', async () => {
    const { boards, scope } = await stored(null);

    expect(await boards.applyBoardMigrations(scope, BOARD_MIGRATIONS)).toEqual([]);
    expect((await building(boards, scope)).tools ?? null).toBeNull();
  });

  it("gives a new project's Work the hand-off grant without rewriting it", () => {
    const execute = workSeedWithTriage().phases.find(phase => phase.key === 'execute');
    expect(execute?.tools).toEqual(['source_control_create_change_request', HAND_OFF]);
  });
});
