/**
 * Writes to a project's stored boards, shared by the boards API and `MastraFactory#upsertBoard()`.
 *
 * Every write is checked against the rules `defineBoard()` enforces, the skills, agents and model packs
 * its runners name, the code behaviour of a code board's copy, and the cards sitting on the board. It then
 * invalidates the project's board cache and records an audit event.
 */

import type { z } from 'zod';
import { findBoardSkillProblems } from '../skills/app-skills.js';

import type { EmitAuditInput } from '../storage/domains/audit/domain.js';
import { isAppBoard, StoredBoardError } from '../storage/domains/boards/base.js';
import type {
  BoardWriteStep,
  StoredBoardInput,
  StoredBoardRecord,
  StoredBoardScope,
  StoredBoardsStorage,
  StoredPhaseInput,
} from '../storage/domains/boards/base.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { LEGACY_REVIEW_BOARD, ReviewBoardInUseError } from '../storage/domains/work-items/legacy-review.js';
import { FACTORY_AGENTS, findBoardAgentProblems } from './board-agents.js';
import type { BoardAgent } from './board-agents.js';
import { findBoardModelPackProblems } from './board-model-packs.js';
import type { BoardModelPacks } from './board-model-packs.js';
import { codeBoardOf } from './define-board.js';
import { isUntouchedReviewSeed } from './project-boards.js';
import type { ProjectBoardCache } from './project-boards.js';
import { boardRegistryOf } from './registry.js';
import { boardForWorkItem } from './semantics.js';
import {
  codeBehaviourConflicts,
  compileStoredBoard,
  sameBoardDefinition,
  storedBoardInputSchema,
  withImplicitDefaultAgent,
} from './stored-board.js';
import { workBoard } from './work.js';

export interface BoardWritesDeps {
  storage: StoredBoardsStorage;
  /** The per-project boards: the code boards and their seeds, skills, agents, model packs, and the cache to invalidate. */
  boards: Pick<
    ProjectBoardCache,
    | 'describe'
    | 'invalidate'
    | 'codeRegistry'
    | 'codeSkills'
    | 'projectSkillNames'
    | 'projectAgents'
    | 'projectModelPacks'
    | 'seedFor'
    | 'upsertsForAllProjects'
  >;
  /** Read to refuse edits that would strand cards; the retired Review board's cards leave `review` through it. */
  workItems: Pick<WorkItemsStorage, 'listShared' | 'releaseReviewCards'>;
}

/** Who writes: stored as the board's author, and the audit event's actor. */
export interface BoardWriter {
  id: string;
  audit(input: EmitAuditInput): Promise<void>;
}

/** A refused board write. `status` and `body` are what the boards API answers with. */
export class BoardWriteError extends Error {
  override name = 'BoardWriteError';
  constructor(
    readonly status: 404 | 409 | 422,
    readonly body: { error: string; message?: string } & Record<string, unknown>,
  ) {
    super(body.message ?? body.error);
  }

  get code(): string {
    return this.body.error;
  }
}

export function issueMessage(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map(issue => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');
}

const UNKNOWN_SKILL = 'but no such skill exists';
const UPSERT_ATTEMPTS = 3;

type BoardDefinition = Omit<StoredBoardInput, 'key'>;

/**
 * A replace's definition with every icon it leaves out taken from the stored board, matching phases by key:
 * only `null` clears an icon. A client from before icons leaves them all out, and its edit must not erase them.
 */
function withStoredIcons(definition: BoardDefinition, stored: StoredBoardRecord): BoardDefinition {
  const storedIcons = new Map(stored.phases.map(phase => [phase.key, phase.icon]));
  return {
    ...definition,
    icon: definition.icon === undefined ? stored.icon : definition.icon,
    phases: definition.phases.map(phase =>
      phase.icon === undefined ? { ...phase, icon: storedIcons.get(phase.key) ?? null } : phase,
    ),
  };
}

/** An app's definition declares the whole board: an icon it leaves out is one it doesn't draw. */
function withDeclaredIcons(definition: BoardDefinition): BoardDefinition {
  return {
    ...definition,
    icon: definition.icon ?? null,
    phases: definition.phases.map(phase => ({ ...phase, icon: phase.icon ?? null })),
  };
}

/** Storage refusals (a stale revision, a missing or existing board) as board write errors. */
async function stored<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof StoredBoardError) {
      throw new BoardWriteError(error.code === 'board_not_found' ? 404 : 409, {
        error: error.code,
        message: error.message,
      });
    }
    if (error instanceof ReviewBoardInUseError) {
      throw new BoardWriteError(409, { error: 'board_in_use', message: error.message, cards: error.cards });
    }
    throw error;
  }
}

export class BoardWrites {
  constructor(private readonly deps: BoardWritesDeps) {}

  /**
   * Code boards can't be created over, and Work can't be deleted while its code handlers run by its
   * key.
   */
  refuseCodeBoard(key: string, action: 'create' | 'edit' | 'delete'): void {
    const { boards } = this.deps;
    const code = boards.codeRegistry.get(key);
    if (!code) return;
    const stored = boards.seedFor(key) !== undefined;
    if (action === 'edit' && stored) return;
    if (action === 'delete' && stored && codeBoardOf(code) !== workBoard) return;
    throw new BoardWriteError(409, {
      error: 'code_board',
      message:
        action === 'delete' && stored
          ? `Board "${key}" is defined in code and can't be deleted; reset it to its default instead.`
          : `Board "${key}" is defined in code and can't be ${action === 'create' ? 'created over' : 'changed'} here.`,
    });
  }

  async existing(scope: StoredBoardScope, key: string): Promise<StoredBoardRecord> {
    const row = await this.deps.storage.get(scope, key);
    if (!row) throw new BoardWriteError(404, { error: 'board_not_found', message: `Board "${key}" does not exist.` });
    return row;
  }

  /**
   * Validates a definition the way `defineBoard()` does, plus what its runners name. An agent must be
   * among `agents`, the ones the project it is stored in may name: without them, Factory's code agent.
   * A pack a phase runs on must be among `modelPacks`, that project's: without them, a phase names
   * no pack and no model.
   * A skill must be the app's or among `projectSkills`, the skills that project created. `null` leaves
   * the runners' skills unchecked, for a caller that checks them per project. A code board's copy is
   * also checked against the code behaviour of its board and phase keys. Returns the board as it is
   * stored, which leaves the code agent implicit on a runner that names it.
   */
  validate(
    input: unknown,
    projectSkills?: ReadonlySet<string> | null,
    agents: readonly BoardAgent[] = FACTORY_AGENTS,
    modelPacks: BoardModelPacks | null = null,
  ): StoredBoardInput {
    const { boards } = this.deps;
    const parsed = storedBoardInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new BoardWriteError(422, { error: 'invalid_board', message: issueMessage(parsed.error.issues) });
    }
    const board = withImplicitDefaultAgent(parsed.data);
    const code = boards.seedFor(board.key) && boards.codeRegistry.get(board.key);
    if (code) {
      const conflicts = codeBehaviourConflicts(board, code);
      if (conflicts.length > 0) {
        throw new BoardWriteError(422, { error: 'code_behaviour', message: conflicts.join(' '), conflicts });
      }
    }
    const registry = boardRegistryOf([code ? compileStoredBoard(board, code) : compileStoredBoard(board)]);
    const unknownAgents = findBoardAgentProblems(registry, agents);
    if (unknownAgents.length > 0) {
      throw new BoardWriteError(422, { error: 'unknown_agent', message: unknownAgents.join(' ') });
    }
    const unknownModelPacks = findBoardModelPackProblems(registry, modelPacks);
    if (unknownModelPacks.length > 0) {
      throw new BoardWriteError(422, { error: 'unknown_model_pack', message: unknownModelPacks.join(' ') });
    }
    if (projectSkills === null) return board;
    const problems = findBoardSkillProblems(registry, boards.codeSkills, undefined, projectSkills);
    const unknown = problems.filter(problem => problem.includes(UNKNOWN_SKILL));
    if (unknown.length > 0) throw new BoardWriteError(422, { error: 'unknown_skill', message: unknown.join(' ') });
    return board;
  }

  /** Creates a board under a key no code board uses. */
  async create(scope: StoredBoardScope, input: unknown, writer: BoardWriter): Promise<StoredBoardRecord> {
    const key = (input as { key?: unknown } | null)?.key;
    if (typeof key === 'string') this.refuseCodeBoard(key, 'create');
    const board = this.validate(
      input,
      await this.deps.boards.projectSkillNames(scope),
      await this.deps.boards.projectAgents(scope),
      await this.deps.boards.projectModelPacks(scope),
    );
    // Factory stores its boards only into a project that has none, so they go in first.
    await this.deps.boards.describe(scope);
    const row = await stored(() =>
      this.deps.storage.create(
        scope,
        board,
        writer.id,
        this.#takeReviewKey(scope, board.key, null),
        // The row an earlier release seeded for the retired Review board is nobody's board.
        board.key === LEGACY_REVIEW_BOARD ? isUntouchedReviewSeed : undefined,
      ),
    );
    this.deps.boards.invalidate(scope);
    await this.#audit(scope, writer, 'created', board);
    return row;
  }

  /**
   * Stores a validated board in a project, after its first load stored Factory's boards: creates
   * it when the project has none under its key, and otherwise replaces the project's board, edited
   * or not, at its current revision, with the same checks as an edit. A write that loses a race
   * with another one rereads and tries again.
   */
  async upsert(
    scope: StoredBoardScope,
    board: StoredBoardInput,
    writer: BoardWriter,
  ): Promise<'inserted' | 'updated' | 'unchanged'> {
    const { storage, boards } = this.deps;
    await boards.describe(scope);
    for (let attempt = 1; ; attempt++) {
      const row = await storage.get(scope, board.key);
      try {
        if (!row) {
          const inserted = await stored(() =>
            storage.insertIfMissing(scope, board, writer.id, this.#takeReviewKey(scope, board.key, null), true),
          );
          if (!inserted) {
            throw new BoardWriteError(409, {
              error: 'revision_mismatch',
              message: `Board "${board.key}" was stored by another write; try again.`,
            });
          }
          boards.invalidate(scope);
          await this.#audit(scope, writer, 'created', board);
          return 'inserted';
        }
        const { key, ...definition } = board;
        const { written } = await this.replace(scope, key, withDeclaredIcons(definition), {
          expectedRevision: row.revision,
          writer,
          app: true,
        });
        return written ? 'updated' : 'unchanged';
      } catch (error) {
        const lost =
          error instanceof BoardWriteError && (error.code === 'revision_mismatch' || error.code === 'board_not_found');
        if (!lost || attempt >= UPSERT_ATTEMPTS) throw error;
      }
    }
  }

  /**
   * Replaces a board's definition at `expectedRevision`. An icon the definition leaves out keeps the
   * stored one, and `null` clears it. Saving it unchanged writes nothing; `written` says whether
   * anything was stored.
   */
  async replace(
    scope: StoredBoardScope,
    key: string,
    definition: BoardDefinition,
    {
      expectedRevision,
      writer,
      app,
    }: {
      expectedRevision: number;
      writer: BoardWriter;
      /** Whether `definition` is the app's (from `upsertBoard`); undefined keeps the board's app-board mark. */
      app?: boolean;
    },
  ): Promise<{ row: StoredBoardRecord; written: boolean }> {
    const { storage, boards } = this.deps;
    this.refuseCodeBoard(key, 'edit');
    const seed = boards.seedFor(key);
    // The project's first load stores Factory's boards.
    if (seed) await boards.describe(scope);
    const row = await this.existing(scope, key);
    const input = this.validate(
      { key, ...withStoredIcons(definition, row) },
      await boards.projectSkillNames(scope),
      await boards.projectAgents(scope),
      await boards.projectModelPacks(scope),
    );
    const takeKey = this.#takeReviewKey(scope, key, row);
    if (row.revision === expectedRevision && sameBoardDefinition(row, input)) {
      // The app's definition, already stored without the mark (as releases before it stored it).
      // The seed the retired Review board left stays as it is: marking it would take the key
      // without the takeover, and the mark only keeps Work migrations off a board.
      if (app !== undefined && isAppBoard(row.createdBy) !== app && !takeKey) {
        const marked = await stored(() => storage.markAppBoard(scope, key, { expectedRevision, app }));
        boards.invalidate(scope);
        return { row: marked, written: false };
      }
      return { row, written: false };
    }
    // No card is on a seed nobody made into a board: the ones stored there are the retired board's.
    if (!takeKey) await this.#checkPhasesFree(scope, row, input.phases);
    const { key: _key, ...replacement } = input;
    const replaced = await stored(() =>
      storage.replace(scope, key, replacement, {
        expectedRevision,
        actor: writer.id,
        app,
        before: takeKey,
      }),
    );
    boards.invalidate(scope);
    await this.#audit(scope, writer, 'updated', input);
    return { row: replaced, written: true };
  }

  /** Deletes a stored board that no card sits on. */
  async remove(
    scope: StoredBoardScope,
    key: string,
    { expectedRevision, writer }: { expectedRevision: number; writer: BoardWriter },
  ): Promise<void> {
    this.refuseCodeBoard(key, 'delete');
    // The project's first load stores Factory's boards.
    if (this.deps.boards.seedFor(key)) await this.deps.boards.describe(scope);
    const row = await this.existing(scope, key);
    const { cards } = await this.#occupancy(scope, key);
    if (cards > 0) {
      throw new BoardWriteError(409, {
        error: 'board_in_use',
        message: `Board "${key}" still has cards; move or delete them first.`,
        cards,
      });
    }
    const { intakeRoutes } = await stored(() => this.deps.storage.delete(scope, key, { expectedRevision }));
    this.deps.boards.invalidate(scope);
    await this.#audit(scope, writer, 'deleted', row);
    for (const route of intakeRoutes) {
      await writer.audit({
        action: 'factory.intake_route.deleted',
        factoryProjectId: scope.factoryProjectId,
        targets: [{ type: 'intake_route', id: route.id, name: route.name }],
        metadata: { boardKey: key, cause: 'board_deleted' },
      });
    }
  }

  /** Rewrites a board Factory stores to Factory's current definition of it, at the next revision. */
  async reset(
    scope: StoredBoardScope,
    key: string,
    { expectedRevision, writer }: { expectedRevision: number; writer: BoardWriter },
  ): Promise<StoredBoardRecord> {
    const { storage, boards } = this.deps;
    const seed = boards.seedFor(key);
    if (!seed) {
      this.refuseCodeBoard(key, 'edit');
      await this.existing(scope, key);
      throw new BoardWriteError(409, {
        error: 'not_code_board',
        message: `Board "${key}" was created in this project and has no default to reset to.`,
      });
    }
    await boards.describe(scope);
    const row = await this.existing(scope, key);
    // A board the app upserts for every project resets to the app's. Factory's Work resets to the
    // Work the project was stored with: today's for a project Factory created with it, Work with
    // Triage for every other. The board then holds the app's definition or Factory's, and is marked so.
    // Read together, before any await, so an app registering its board meanwhile can't mark Factory's.
    const app = boards.upsertsForAllProjects(key);
    const definition = boards.seedFor(key, row) ?? seed;
    await this.#checkPhasesFree(scope, row, definition.phases);
    const reset = await stored(() =>
      storage.resetTo(scope, key, definition, { expectedRevision, actor: writer.id, app }),
    );
    boards.invalidate(scope);
    await this.#audit(scope, writer, 'reset', row);
    return reset;
  }

  /**
   * What a write does first, in its transaction, when it gives the project a board of its own
   * under `review` (none is stored, or only the seed an earlier release left): the cards the
   * retired Review board left stored there get their Work placement, so the new board starts
   * empty. Refused while one of them is still open.
   */
  #takeReviewKey(scope: StoredBoardScope, key: string, row: StoredBoardRecord | null): BoardWriteStep | undefined {
    if (key !== LEGACY_REVIEW_BOARD || (row && !isUntouchedReviewSeed(row))) return undefined;
    return ops => this.deps.workItems.releaseReviewCards(ops, scope, { open: 'refuse' });
  }

  /** The cards on a board, and how many sit in each phase. */
  async #occupancy(scope: StoredBoardScope, key: string): Promise<{ cards: number; phases: Map<string, number> }> {
    const phases = new Map<string, number>();
    let cards = 0;
    for (const item of await this.deps.workItems.listShared(scope)) {
      if (boardForWorkItem(item) !== key) continue;
      cards++;
      for (const stage of new Set(item.stages)) phases.set(stage, (phases.get(stage) ?? 0) + 1);
    }
    return { cards, phases };
  }

  /** Refuses a change that removes, or changes the kind of, a phase cards sit in. */
  async #checkPhasesFree(
    scope: StoredBoardScope,
    row: StoredBoardRecord,
    next: readonly StoredPhaseInput[],
  ): Promise<void> {
    const kinds = new Map(next.map(phase => [phase.key, phase.kind]));
    const changed = row.phases.filter(phase => kinds.get(phase.key) !== phase.kind).map(phase => phase.key);
    if (changed.length === 0) return;
    const occupancy = (await this.#occupancy(scope, row.key)).phases;
    const inUse = Object.fromEntries(changed.flatMap(key => (occupancy.get(key) ? [[key, occupancy.get(key)!]] : [])));
    if (Object.keys(inUse).length === 0) return;
    throw new BoardWriteError(409, {
      error: 'phase_in_use',
      message: `Cards sit in ${Object.entries(inUse)
        .map(([key, count]) => `"${key}" (${count})`)
        .join(', ')}; move them before removing those phases or changing their kind.`,
      phases: inUse,
    });
  }

  async #audit(
    scope: StoredBoardScope,
    writer: BoardWriter,
    action: 'created' | 'updated' | 'deleted' | 'reset',
    board: { key: string; name: string },
  ): Promise<void> {
    await writer.audit({
      action: `factory.board.${action}`,
      factoryProjectId: scope.factoryProjectId,
      targets: [{ type: 'board', id: board.key, name: board.name }],
    });
  }
}
