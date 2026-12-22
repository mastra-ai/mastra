import { CREATE_CHANGE_REQUEST_TOOL, HAND_OFF_CHANGE_REQUEST_TOOL } from '@internal/factory-contract';
import { ICON_HUES } from '@internal/icons';
import type { IconAppearance, StoredIcon } from '@internal/icons';
import { REVIEW_EXIT_OUTCOMES } from '../review-verdict.js';
import type {
  BoardMigrationContext,
  StoredBoardInput,
  StoredBoardMigration,
  StoredBoardRecord,
  StoredPhaseInput,
  StoredPhaseOutcome,
  StoredPhaseRecord,
} from '../storage/domains/boards/base.js';
import { MAX_OUTCOMES, RETIRED_PHASE_TOOLS, REVIEW_CONTEXT } from './define-board.js';
import type { OutcomeCounts } from './phase-outcomes.js';
import { boardDefinitionOf, storedNextPhases } from './stored-board.js';
import { workSeedWithTriage } from './work-seeds.js';
import { BUILD_OBJECTIVE, OWN_CARD_HAND_OFF, REVIEW_CHANGE_REQUEST_TOOL, workBoard } from './work.js';

const MIGRATED_FIELDS = ['runner', 'exitTool', 'tools', 'autoStart', 'autoStartWhen', 'nextPhases'] as const;
type MigratedField = (typeof MIGRATED_FIELDS)[number];

const PHASE_DEFAULTS = { exitTool: [null], tools: [null], autoStart: [null], autoStartWhen: [null] } as const;

/**
 * What Factory stored for Work's working phases before they had runners: the seed of #29317, and
 * #29346's for the `nextPhases` it changed. Frozen: a value listed here is one a project can only
 * hold because Factory wrote it, so the migration may replace it.
 */
const OLD_WORK_SEED: Readonly<Record<string, Readonly<Record<MigratedField, readonly unknown[]>>>> = {
  triage: {
    ...PHASE_DEFAULTS,
    runner: [{ context: 'triage' }],
    nextPhases: [['intake', 'planning', 'done', 'canceled']],
  },
  planning: {
    ...PHASE_DEFAULTS,
    runner: [{ context: 'work' }],
    exitTool: [{ id: 'submit_plan', autoApprove: false }],
    nextPhases: [['execute', 'triage', 'intake', 'done', 'canceled']],
  },
  execute: {
    ...PHASE_DEFAULTS,
    runner: [{ context: 'work' }],
    nextPhases: [['review', 'planning', 'done', 'canceled']],
  },
  review: {
    ...PHASE_DEFAULTS,
    runner: [{ context: 'work' }],
    nextPhases: [
      ['execute', 'intake', 'done', 'canceled'],
      ['execute', 'intake', 'pr-review', 'done', 'canceled'],
    ],
  },
  'pr-review': {
    ...PHASE_DEFAULTS,
    runner: [{ context: 'work' }],
    nextPhases: [
      ['intake', 'done', 'canceled'],
      ['intake', 'planning', 'execute', 'done', 'canceled'],
    ],
  },
};

/** Building's goal while Work still had its self-review phase. */
const SELF_REVIEW_BUILD_OBJECTIVE =
  'Build the plan approved in Planning for this work item. Done when every step of that plan is implemented on ' +
  "the work branch; the plan's verification gates (the tests, typecheck and lint it names, else the narrowest " +
  'relevant ones) were run on the final head and passed; the branch is pushed; and the builder reported its ' +
  "outcome with factory_report_outcome (review or pr-review as the builder's hand-off says, or planning if the " +
  "plan proved wrong); the builder's latest message names the outcome and the pushed head. Factory moves the " +
  'card once the run ends. ' +
  OWN_CARD_HAND_OFF +
  ' Continue while any of that is missing. Waiting only when the agent asked a person a question it cannot ' +
  'answer from the repository.';

/** The hand-off clause Building's goals ended with while builders moved the card themselves. */
const MOVE_TOOL_OWN_CARD_HAND_OFF =
  'Also done, with the card left in Building, when the change request was opened but is tracked on its own card ' +
  "and the builder's latest message posts its link and says a person should confirm it is reviewed there.";

/**
 * Building's goals as Factory stored them while builders moved the card with
 * factory_transition_work_item, and the goal each became once builders report an outcome. Frozen:
 * a stored objective equal to one of these is text only Factory wrote, so the migration may replace it.
 */
const MOVE_TOOL_BUILD_OBJECTIVES: ReadonlyMap<string, string> = new Map([
  [
    'Build the plan approved in Planning for this work item. Done when every step of that plan is implemented on ' +
      "the work branch; the plan's verification gates (the tests, typecheck and lint it names, else the narrowest " +
      'relevant ones) were run on the final head and passed; the branch is pushed; and the card was moved on with ' +
      'factory_transition_work_item out of Building (to Review after opening the change request, or back to ' +
      "Planning if the plan proved wrong); the builder's latest message names the move and the pushed head. " +
      MOVE_TOOL_OWN_CARD_HAND_OFF +
      ' Continue while any of that is missing. Waiting only when the agent asked a person a question it cannot ' +
      'answer from the repository.',
    BUILD_OBJECTIVE,
  ],
  [
    'Build the plan approved in Planning for this work item. Done when every step of that plan is implemented on ' +
      "the work branch; the plan's verification gates (the tests, typecheck and lint it names, else the narrowest " +
      'relevant ones) were run on the final head and passed; the branch is pushed; and the card was moved on with ' +
      "factory_transition_work_item out of Building (to Review or PR review as the builder's hand-off says, or back to " +
      "Planning if the plan proved wrong); the builder's latest message names the move and the pushed head. " +
      MOVE_TOOL_OWN_CARD_HAND_OFF +
      ' Continue while any of that is missing. Waiting only when the agent asked a person a question it cannot ' +
      'answer from the repository.',
    SELF_REVIEW_BUILD_OBJECTIVE,
  ],
]);

/**
 * The Work seed this migration fills from: Work as it was while it had its self-review phase and
 * Triage. Only projects stored before then hold the old defaults it replaces, and their rows still
 * have those phases, so they get their runners (and keep their moves into Triage) rather than
 * today's seed, which has neither.
 */
export function workSeedWithSelfReview(): StoredBoardInput {
  const seed = workSeedWithTriage();
  const phases = seed.phases.flatMap((phase): StoredPhaseInput[] => {
    if (phase.key === 'pr-review') {
      // Pull request review still ended with the retired verdict tool, which it was granted.
      const { outcomes: _outcomes, exitTool: _exitTool, ...review } = phase;
      return [{ ...review, tools: ['factory_record_review_verdict', 'factory_review_source'] }];
    }
    if (phase.key !== 'execute') return [phase];
    const goal = phase.runner?.goal && { ...phase.runner.goal, objective: SELF_REVIEW_BUILD_OBJECTIVE };
    // Building's outcomes send the change request straight to PR review; with self-review its
    // session reports one outcome per next phase instead, and self-review opens the change request.
    const { outcomes: _outcomes, tools: _tools, ...building } = phase;
    return [
      {
        ...building,
        runner: { ...phase.runner, ...(goal ? { goal } : {}) },
        nextPhases: ['review', 'pr-review', 'planning', 'done', 'canceled'],
      },
      {
        key: 'review',
        name: 'Review',
        kind: 'working',
        icon: { name: 'merge-request', hue: ICON_HUES.green } satisfies IconAppearance,
        runner: { skill: 'factory-self-review', context: 'review' },
        autoStart: true,
        autoStartWhen: { operator: 'AND', conditions: [{ field: 'item.pullRequest', operator: 'not_exists' }] },
        tools: ['factory_record_review_verdict'],
        nextPhases: ['execute', 'intake', 'pr-review', 'done', 'canceled'],
      },
    ];
  });
  return { ...seed, phases };
}

/** Stable JSON with sorted keys; an unset field, `null`, `false` and no tools all read the same. */
function canonical(field: MigratedField, value: unknown): string {
  if (value === undefined || value === null || value === false) return 'null';
  if (field === 'tools' && Array.isArray(value) && value.length === 0) return 'null';
  return JSON.stringify(sorted(value));
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, sorted(entry)]),
  );
}

function toInput({ position: _position, ...phase }: StoredPhaseRecord): StoredPhaseInput {
  return phase;
}

/** Whether Factory may write the new value over the stored one: the stored one is still an old default. */
function stillOldDefault(phaseKey: string, field: MigratedField, stored: unknown): boolean {
  const old = OLD_WORK_SEED[phaseKey]?.[field] ?? [];
  const current = canonical(field, stored);
  return old.some(value => canonical(field, value) === current);
}

/**
 * Gives a project's stored Work board the phase runners, goal, automatic starts and phase tools
 * of Factory's Work seed, field by field: only a field that still holds the value Factory
 * stored before is filled, so every field a person edited stays as they left it. A phase the
 * row lacks, or holds as another kind, is left alone, as is a move to a phase the row lacks.
 */
type StoredRunner = StoredPhaseInput['runner'];

/**
 * The seed's runner parts a stored runner still lacks or holds at the old default: `context` when
 * it is the old seed's, `skill` and `goal` when unset (the old seed set neither). Instructions and
 * any part a person set stay as they are.
 */
function migrateRunner(
  phaseKey: string,
  stored: StoredRunner,
  target: StoredRunner,
): { value: NonNullable<StoredRunner>; filled: string[] } | undefined {
  if (!target) return undefined;
  const value: NonNullable<StoredRunner> = { ...(stored ?? {}) };
  const filled: string[] = [];
  const oldContexts = (OLD_WORK_SEED[phaseKey]?.runner ?? []).map(old => (old as { context?: string }).context);
  if (
    target.context !== undefined &&
    value.context !== target.context &&
    (value.context === undefined || oldContexts.includes(value.context))
  ) {
    value.context = target.context;
    filled.push('context');
  }
  if (target.skill !== undefined && value.skill === undefined) {
    value.skill = target.skill;
    filled.push('skill');
  }
  if (target.goal !== undefined && value.goal === undefined) {
    value.goal = target.goal;
    filled.push('goal');
  }
  return filled.length > 0 ? { value, filled } : undefined;
}

export function migrateWorkPhaseRunners(
  board: StoredBoardRecord,
  seed = workSeedWithSelfReview(),
):
  | {
      board: { name: string; description: string | null; icon: StoredIcon | null; phases: StoredPhaseInput[] };
      filled: string[];
    }
  | undefined {
  const phaseKeys = new Set(board.phases.map(phase => phase.key));
  const filled: string[] = [];
  const phases = board.phases.map(record => {
    const phase = toInput(record);
    const target = seed.phases.find(candidate => candidate.key === phase.key);
    if (!target || target.kind !== phase.kind || !OLD_WORK_SEED[phase.key]) return phase;
    const next: StoredPhaseInput = { ...phase };
    // The runner is migrated part by part: a person who only wrote instructions (the one part the
    // old seed left editable) still gets the skill, goal and context, and keeps the instructions.
    const runner = migrateRunner(phase.key, phase.runner, target.runner);
    if (runner) {
      next.runner = runner.value;
      filled.push(...runner.filled.map(part => `${phase.key}.runner.${part}`));
    }
    for (const field of MIGRATED_FIELDS) {
      if (field === 'runner') continue;
      // Retired tools only mark a review phase that still ends with a verdict; one that declares
      // outcomes already ends the way they would have.
      if (field === 'tools' && phase.outcomes?.length) continue;
      const value = target[field] ?? null;
      if (canonical(field, value) === canonical(field, phase[field])) continue;
      if (!stillOldDefault(phase.key, field, phase[field])) continue;
      if (field === 'nextPhases' && !(value as string[]).every(key => phaseKeys.has(key))) continue;
      Object.assign(next, { [field]: value });
      filled.push(`${phase.key}.${field}`);
    }
    const moves = next.nextPhases ?? [...phaseKeys].filter(key => key !== phase.key);
    const revert = (field: MigratedField) => {
      if (!filled.includes(`${phase.key}.${field}`)) return;
      Object.assign(next, { [field]: phase[field] });
      filled.splice(filled.indexOf(`${phase.key}.${field}`), 1);
    };
    // The seed's goal is done only once the card moved on along the seed's moves (Building to PR
    // review, say): a phase whose moves a person narrowed runs the skill without the goal, rather
    // than judging a goal it may never meet.
    const seedMoves = (target.nextPhases ?? []).filter(key => phaseKeys.has(key));
    if (
      filled.includes(`${phase.key}.runner.goal`) &&
      next.runner?.goal &&
      !seedMoves.every(key => moves.includes(key))
    ) {
      const { goal: _goal, ...runner } = next.runner;
      next.runner = runner;
    }
    // Auto-start and Factory tools serve the seed's skill; a phase running another skill keeps its own.
    if (next.runner?.skill !== target.runner?.skill || next.runner?.context !== target.runner?.context) {
      for (const field of ['tools', 'autoStart', 'autoStartWhen'] as const) revert(field);
    }
    if (filled.includes(`${phase.key}.runner.goal`) && !next.runner?.goal) {
      filled.splice(filled.indexOf(`${phase.key}.runner.goal`), 1);
    }
    return next;
  });
  if (filled.length === 0) return undefined;
  return { board: { name: board.name, description: board.description, icon: board.icon, phases }, filled };
}

export const WORK_PHASE_RUNNERS_MIGRATION: StoredBoardMigration = {
  key: 'work-phase-runners-v1',
  boardKey: workBoard.id,
  migrate: board => migrateWorkPhaseRunners(board),
};

/**
 * A stored board's review phases. On a board stored before `review-outcomes-v1`, as the retired
 * phase tools marked them: `pullRequestReview` is the first review-seat phase granting
 * `factory_review_source`; `selfReview` the first other one granting `factory_record_review_verdict`
 * and not `factory_review_source`. On any other board, `selfReview` is the first review phase that
 * grants opening a change request and `pullRequestReview` the first other review phase. `build` is
 * the last other working phase that moves into self-review, else into the pull request review.
 */
function reviewPhases<Phase extends StoredPhaseInput>(board: { phases: readonly Phase[] }) {
  const reviews = (phase: Phase) => phase.kind === 'working' && phase.runner?.context === REVIEW_CONTEXT;
  const grants = (phase: Phase, tool: string) => reviews(phase) && (phase.tools ?? []).includes(tool);
  const retired = board.phases.some(phase => phase.tools?.some(tool => RETIRED_PHASE_TOOLS.has(tool)));
  const pullRequestReview = retired
    ? board.phases.find(phase => grants(phase, 'factory_review_source'))
    : board.phases.find(phase => reviews(phase) && !grants(phase, CREATE_CHANGE_REQUEST_TOOL));
  const selfReview = board.phases.find(phase =>
    retired
      ? phase !== pullRequestReview &&
        grants(phase, 'factory_record_review_verdict') &&
        !grants(phase, 'factory_review_source')
      : grants(phase, CREATE_CHANGE_REQUEST_TOOL),
  );
  const handoff = selfReview ?? pullRequestReview;
  const build = handoff
    ? board.phases.findLast(
        phase =>
          phase.kind === 'working' &&
          phase !== pullRequestReview &&
          phase !== selfReview &&
          storedNextPhases(phase, board.phases).includes(handoff.key),
      )
    : undefined;
  return { pullRequestReview, selfReview, build, retired };
}

/**
 * `phase` without outcomes into the `removed` phase: they go to `fallback` when the phase moves
 * there and no other outcome does, else they are dropped, along with the exit tool's use of them.
 */
function withoutOutcomesInto(phase: StoredPhaseInput, removed: string, fallback: string | undefined): StoredPhaseInput {
  const next = { ...phase };
  // The exit tool names outcomes when the phase has them, and next phases when it does not.
  let gone = new Set([removed]);
  if (phase.outcomes?.length) {
    const canFallBack = fallback !== undefined && (phase.nextPhases?.includes(fallback) ?? true);
    const outcomes: typeof phase.outcomes = [];
    let covered = !canFallBack || phase.outcomes.some(({ to }) => to === fallback);
    gone = new Set();
    for (const outcome of phase.outcomes) {
      if (outcome.to !== removed) outcomes.push(outcome);
      else if (!covered) {
        outcomes.push({ ...outcome, to: fallback! });
        covered = true;
      } else gone.add(outcome.key);
    }
    next.outcomes = outcomes.length > 0 ? outcomes : null;
  }
  if (phase.exitTool) {
    const { approved, refused, ...exitTool } = phase.exitTool;
    next.exitTool = {
      ...exitTool,
      ...(approved !== undefined && !gone.has(approved) ? { approved } : {}),
      ...(refused !== undefined && !gone.has(refused) ? { refused } : {}),
    };
  }
  return next;
}

/**
 * Carries a project's retired self-review switch into its boards: with the switch off, a card went
 * past any board's self-review phase, so the phase goes, with every move into it. A board is left
 * as it is, with a warning, when its code board declares the phase (without it the board would run
 * without its code rules), when cards sit in the phase (removing it would strand them), when its
 * build phase could only reach the pull request review through it, or when it is another phase's
 * only move.
 */
export function migrateSelfReviewSwitch(
  board: StoredBoardRecord,
  context: BoardMigrationContext,
): { board: Omit<StoredBoardInput, 'key'>; filled: string[] } | undefined {
  if (!context.retiredSettings || context.retiredSettings.selfReviewEnabled) return undefined;
  const { pullRequestReview, selfReview, build } = reviewPhases(board);
  if (!selfReview) return undefined;
  const phase = selfReview.key;
  const keep = (reason: string) => {
    context.warn(
      `Board "${board.key}" keeps its self-review phase "${phase}": ${reason}. The project's self-review ` +
        'setting was off; remove the phase to keep skipping self-review.',
    );
    return undefined;
  };
  if (context.codePhases(board.key)?.has(phase)) return keep('its code declares it, so remove it in code first');
  // Without the cards it could strand some in the phase: the project's next load runs it again.
  if (!context.occupiedPhases) throw new Error("the project's cards can't be read yet");
  if (context.occupiedPhases.get(board.key)?.has(phase)) return keep('cards sit in it, move them first');
  if (build && !(pullRequestReview && storedNextPhases(build, board.phases).includes(pullRequestReview.key))) {
    return keep(`"${build.key}" can't move to a pull request review without it, add that move first`);
  }
  const stranded = board.phases.find(
    record => record.key !== phase && record.nextPhases?.length && record.nextPhases.every(key => key === phase),
  );
  if (stranded) return keep(`it is the only move out of "${stranded.key}", give that phase another move first`);
  const remaining = board.phases
    .filter(record => record.key !== phase)
    .map(record => {
      const next = toInput(record);
      if (next.nextPhases) next.nextPhases = next.nextPhases.filter(key => key !== phase);
      return withoutOutcomesInto(next, phase, pullRequestReview?.key);
    });
  // Without self-review no phase grants opening change requests, so every phase may, as before.
  const phases = remaining;
  return {
    board: { name: board.name, description: board.description, icon: board.icon, phases },
    filled: [`${phase} removed`],
  };
}

/**
 * Carries a project's retired auto-run switch into its boards: with it on, every run started
 * without a person, so every working phase starts on its own, for every card (`autoStartWhen`
 * cleared). With it off a run started on its own only where the phase said so, as it does now.
 */
export function migrateAutoRunSwitch(
  board: StoredBoardRecord,
  context: BoardMigrationContext,
): { board: Omit<StoredBoardInput, 'key'>; filled: string[] } | undefined {
  if (!context.retiredSettings?.autoRunEnabled) return undefined;
  const filled: string[] = [];
  const phases = board.phases.map(record => {
    const phase = toInput(record);
    if (phase.kind !== 'working' || (phase.autoStart && !phase.autoStartWhen)) return phase;
    filled.push(`${phase.key}.autoStart`);
    return { ...phase, autoStart: true, autoStartWhen: null };
  });
  if (filled.length === 0) return undefined;
  return { board: { name: board.name, description: board.description, icon: board.icon, phases }, filled };
}

export const SELF_REVIEW_MIGRATION: StoredBoardMigration = {
  key: 'self-review-switch-v1',
  boardKey: null,
  migrate: migrateSelfReviewSwitch,
};

export const AUTO_RUN_MIGRATION: StoredBoardMigration = {
  key: 'auto-run-switch-v1',
  boardKey: null,
  migrate: migrateAutoRunSwitch,
};

/**
 * Moves a project's stored Work board from builders moving the card to sessions reporting outcomes:
 * Building's goal, while it is still text Factory wrote, asks for an outcome instead of a move, and
 * Planning and Building get the seed's outcomes when they list none and every outcome's phase is
 * still one of their moves. Anything a person wrote stays; a phase without outcomes reports one
 * per next phase.
 */
export function migrateWorkPhaseOutcomes(board: StoredBoardRecord):
  | {
      board: { name: string; description: string | null; icon: StoredIcon | null; phases: StoredPhaseInput[] };
      filled: string[];
    }
  | undefined {
  const seed = boardDefinitionOf(workBoard);
  const filled: string[] = [];
  const phases = board.phases.map(record => {
    const phase = toInput(record);
    if (phase.kind !== 'working') return phase;
    const next: StoredPhaseInput = { ...phase };
    const objective = phase.runner?.goal?.objective;
    const replacement = objective === undefined ? undefined : MOVE_TOOL_BUILD_OBJECTIVES.get(objective);
    if (replacement && next.runner?.goal) {
      next.runner = { ...next.runner, goal: { ...next.runner.goal, objective: replacement } };
      filled.push(`${phase.key}.runner.goal.objective`);
    }
    const target = seed.phases.find(candidate => candidate.key === phase.key);
    const moves = phase.nextPhases ?? board.phases.filter(other => other.key !== phase.key).map(other => other.key);
    // Building gets them only while it still has the seed's moves: one that also moves into a
    // self-review phase keeps one outcome per next phase, which its goal names. Planning gets them
    // whenever it can make every seed move, so submit_plan keeps reporting `advance` in a project
    // that still has Triage (its planner no longer sends cards back there; a person can).
    const seedMoves = target?.nextPhases ?? [];
    const fits =
      phase.key === 'execute'
        ? moves.length === seedMoves.length && seedMoves.every(key => moves.includes(key))
        : (target?.outcomes ?? []).every(outcome => moves.includes(outcome.to));
    if (!phase.outcomes?.length && target?.kind === 'working' && target.outcomes?.length && fits) {
      next.outcomes = target.outcomes.map(outcome => ({ ...outcome }));
      filled.push(`${phase.key}.outcomes`);
    }
    return next;
  });
  if (filled.length === 0) return undefined;
  return { board: { name: board.name, description: board.description, icon: board.icon, phases }, filled };
}

export const WORK_PHASE_OUTCOMES_MIGRATION: StoredBoardMigration = {
  key: 'work-phase-outcomes-v1',
  boardKey: workBoard.id,
  migrate: board => migrateWorkPhaseOutcomes(board),
};

/**
 * The outcome the retired self-review verdict stamped when it requested changes. A card that
 * self-reviewed under it counted its rounds in `selfReviewRounds` instead of outcome counts.
 */
const LEGACY_SELF_REVIEW_REQUEST_CHANGES = 'request-changes';
/** The outcome the migrated self-review phase reports for the retired verdict's approval. */
const LEGACY_SELF_REVIEW_APPROVE = 'approve';
/** The outcome the retired verdict stamped when self-review parked the card for a person. */
const LEGACY_SELF_REVIEW_PARK = 'park';
/** The retired verdict parked the card after this many requested changes; the self-review skill now decides. */
const LEGACY_SELF_REVIEW_ROUND_LIMIT = 3;

/** The exit tool a migrated self-review ends with. */
const SELF_REVIEW_TOOL = 'factory_self_review';

/**
 * A card's self-review verdict from before reviews ended with outcomes, as the outcome its migrated
 * self-review phase would have reported; undefined when it has none.
 */
export function legacyGateRecord(
  metadata: Record<string, unknown> | null | undefined,
): { outcome: string; at?: string; headSha?: string } | undefined {
  const verdict = metadata?.selfReviewVerdict;
  if (verdict !== 'approve' && verdict !== 'request changes') return undefined;
  const at = metadata?.selfReviewedAt;
  const headSha = metadata?.selfReviewedHeadSha;
  return {
    outcome: verdict === 'approve' ? LEGACY_SELF_REVIEW_APPROVE : LEGACY_SELF_REVIEW_REQUEST_CHANGES,
    ...(typeof at === 'string' ? { at } : {}),
    ...(typeof headSha === 'string' ? { headSha: headSha.toLowerCase() } : {}),
  };
}

/**
 * Outcome counts for a card that has none yet but counted self-review rounds the old way: the
 * rounds of its current set (the count only ever grew; every LEGACY_SELF_REVIEW_ROUND_LIMIT-th round
 * parked the card and began a new set) become requested changes on its self-review phase.
 * Undefined when there is nothing to carry.
 */
export function legacyOutcomeCounts(
  metadata: Record<string, unknown> | null | undefined,
  selfReviewPhase: string | undefined,
): OutcomeCounts | undefined {
  const rounds = metadata?.selfReviewRounds;
  if (selfReviewPhase === undefined || typeof rounds !== 'number' || !Number.isInteger(rounds) || rounds <= 0) {
    return undefined;
  }
  const current = rounds % LEGACY_SELF_REVIEW_ROUND_LIMIT;
  return current === 0 ? undefined : { [selfReviewPhase]: { [LEGACY_SELF_REVIEW_REQUEST_CHANGES]: current } };
}

/**
 * A board's review phases as outcomes and tool grants, the way the retired verdict tool behaved,
 * without the retired phase tools:
 * - self-review: `request-changes` goes back to the build phase, `approve` keeps the card until
 *   its change request is seen, `park` goes to the board's first phase for a person. It ends with
 *   `factory_self_review`, approving on its own, which reports the outcome it names (opening the
 *   change request first for `approve`). It alone opens change requests: it grants
 *   `source_control_create_change_request`, which the build phase no longer does.
 * - pull request review: `approve` keeps the card where it is, `request-changes` sends it back to
 *   the build phase (a pull request's own card stays: it follows its pull request).
 * Outcomes a phase already declares, or whose phase is not one of its moves, are left out, and so
 * are those past the compiler's outcome limit, in the order above.
 * Undefined when nothing changes.
 */
export function withReviewOutcomes(phases: readonly StoredPhaseInput[]): StoredPhaseInput[] | undefined {
  const { pullRequestReview, selfReview, build, retired } = reviewPhases({ phases });
  const added = new Map<StoredPhaseInput, StoredPhaseOutcome[]>();
  const add = (phase: StoredPhaseInput, outcomes: { key: string; label: string; to: string | undefined }[]) => {
    const moves = storedNextPhases(phase, phases);
    const declared = new Set((phase.outcomes ?? []).map(({ key }) => key));
    const missing = outcomes
      .flatMap(({ key, label, to }) =>
        to !== undefined && !declared.has(key) && (to === phase.key || moves.includes(to)) ? [{ key, label, to }] : [],
      )
      .slice(0, Math.max(0, MAX_OUTCOMES - declared.size));
    if (missing.length) added.set(phase, missing);
  };
  if (selfReview && build) {
    add(selfReview, [
      // Approval opens the change request; the pull request intake rule moves the card on once it is seen.
      { key: LEGACY_SELF_REVIEW_APPROVE, label: 'Approved', to: selfReview.key },
      { key: LEGACY_SELF_REVIEW_REQUEST_CHANGES, label: 'Changes requested', to: build.key },
      { key: LEGACY_SELF_REVIEW_PARK, label: 'Needs a person', to: phases[0]?.key },
    ]);
  }
  // Only a phase granted a retired review tool reported reviews through it: a review-context phase
  // on any other board reports the outcomes it declares, and keeps them.
  if (pullRequestReview && retired) {
    const back = build && storedNextPhases(pullRequestReview, phases).includes(build.key) ? build : pullRequestReview;
    add(pullRequestReview, [
      { key: LEGACY_SELF_REVIEW_APPROVE, label: 'Approved', to: pullRequestReview.key },
      { key: LEGACY_SELF_REVIEW_REQUEST_CHANGES, label: 'Changes requested', to: back.key },
    ]);
  }
  const approves =
    selfReview !== undefined &&
    [...(selfReview.outcomes ?? []), ...(added.get(selfReview) ?? [])].some(
      ({ key }) => key === LEGACY_SELF_REVIEW_APPROVE,
    );
  const migrated = phases.map(phase => {
    const next: StoredPhaseInput = { ...phase };
    // Under self-review, the build phase never opened change requests, even where Work's seed
    // since gave it the grant.
    const revoked = (tool: string) =>
      RETIRED_PHASE_TOOLS.has(tool) || (retired && phase === build && tool === CREATE_CHANGE_REQUEST_TOOL);
    const tools = phase.tools?.filter(tool => !revoked(tool)) ?? [];
    if (phase === selfReview) {
      if (!tools.includes(CREATE_CHANGE_REQUEST_TOOL)) tools.push(CREATE_CHANGE_REQUEST_TOOL);
      // factory_self_review names the outcome it reports, so its approval and refusal map to none.
      if (approves && !phase.exitTool) next.exitTool = { id: SELF_REVIEW_TOOL, autoApprove: true };
    }
    if (tools.length) next.tools = tools;
    else if (phase.tools?.length) delete next.tools;
    const outcomes = added.get(phase);
    if (outcomes) next.outcomes = [...(phase.outcomes ?? []), ...outcomes];
    return next;
  });
  const filled = withApprovedExits(migrated);
  return JSON.stringify(filled) === JSON.stringify(phases) ? undefined : filled;
}

/**
 * Writes down the outcome each exit tool's approval reports where a phase leaves it to the
 * default compile picks (its `advance` outcome, else its only outcome into a working phase, else
 * its only outcome), so the board says it. A phase with no such outcome is left as it is, and so is
 * one ending with factory_self_review, whose call names the outcome it reports.
 */
function withApprovedExits(phases: StoredPhaseInput[]): StoredPhaseInput[] {
  const kinds = new Map(phases.map(phase => [phase.key, phase.kind]));
  return phases.map(phase => {
    if (!phase.exitTool || phase.exitTool.approved !== undefined || phase.exitTool.id === SELF_REVIEW_TOOL)
      return phase;
    const outcomes =
      phase.outcomes ??
      storedNextPhases(phase, phases)
        .filter(to => to !== phase.key)
        .map(to => ({ key: to, to }));
    const intoWorking = outcomes.filter(({ to }) => kinds.get(to) === 'working');
    const approved = outcomes.some(({ key }) => key === 'advance')
      ? 'advance'
      : intoWorking.length === 1
        ? intoWorking[0]!.key
        : outcomes.length === 1
          ? outcomes[0]!.key
          : undefined;
    return approved === undefined ? phase : { ...phase, exitTool: { ...phase.exitTool, approved } };
  });
}

/**
 * Ends reviews with outcomes on every stored board: its review phases get the outcomes the retired
 * verdict tool stood for, a self-review phase opens change requests in place of its build phase, and no phase keeps
 * the retired phase tools.
 */
export function migrateReviewOutcomes(
  board: StoredBoardRecord,
): { board: Omit<StoredBoardInput, 'key'>; filled: string[] } | undefined {
  const phases = withReviewOutcomes(board.phases.map(toInput));
  if (!phases) return undefined;
  return {
    board: { name: board.name, description: board.description, icon: board.icon, phases },
    filled: ['review outcomes', 'self-review exit tool', 'exit tool approvals', 'retired phase tools'],
  };
}

export const REVIEW_OUTCOMES_MIGRATION: StoredBoardMigration = {
  key: 'review-outcomes-v1',
  boardKey: null,
  migrate: board => migrateReviewOutcomes(board),
};

/**
 * Gives a project's stored Work board the review tools its Review phase grants, so only the
 * reviewer approves a change request or asks for reviewers. A Review phase with tools of its own
 * keeps them: a person chose those.
 */
export function migrateWorkReviewTools(
  board: StoredBoardRecord,
): { board: Omit<StoredBoardInput, 'key'>; filled: string[] } | undefined {
  const granted = boardDefinitionOf(workBoard).phases.find(phase => phase.key === 'pr-review')?.tools;
  if (!granted?.length) return undefined;
  const filled: string[] = [];
  const phases = board.phases.map(record => {
    const phase = toInput(record);
    if (phase.key !== 'pr-review' || phase.kind !== 'working' || phase.tools?.length) return phase;
    filled.push('pr-review.tools');
    return { ...phase, tools: [...granted] };
  });
  if (filled.length === 0) return undefined;
  return { board: { name: board.name, description: board.description, icon: board.icon, phases }, filled };
}

export const WORK_REVIEW_TOOLS_MIGRATION: StoredBoardMigration = {
  key: 'work-review-tools-v1',
  boardKey: workBoard.id,
  migrate: board => migrateWorkReviewTools(board),
};

/**
 * Grants an older Work's Building the hand-off tool beside the create tool, so a build answering
 * review feedback comments on the open change request instead of leaving no note.
 */
export function migrateWorkBuildHandOff(
  board: StoredBoardRecord,
): { board: Omit<StoredBoardInput, 'key'>; filled: string[] } | undefined {
  // Building grants the hand-off beside the create tool; a Building that grants neither leaves
  // both open to every phase already.
  const filled: string[] = [];
  const phases = board.phases.map(record => {
    const phase = toInput(record);
    const tools = phase.tools ?? [];
    if (phase.key !== 'execute' || phase.kind !== 'working') return phase;
    if (!tools.includes(CREATE_CHANGE_REQUEST_TOOL) || tools.includes(HAND_OFF_CHANGE_REQUEST_TOOL)) return phase;
    filled.push('execute.tools');
    return { ...phase, tools: [...tools, HAND_OFF_CHANGE_REQUEST_TOOL] };
  });
  if (filled.length === 0) return undefined;
  return { board: { name: board.name, description: board.description, icon: board.icon, phases }, filled };
}

export const WORK_BUILD_HAND_OFF_MIGRATION: StoredBoardMigration = {
  key: 'work-build-hand-off-v1',
  boardKey: workBoard.id,
  migrate: board => migrateWorkBuildHandOff(board),
};

/** The icon of each phase Factory's Work board has had, by key, Triage and self-review included. */
const WORK_SEED_ICONS: ReadonlyMap<string, StoredIcon> = new Map(
  workSeedWithSelfReview().phases.flatMap(({ key, icon }) => (icon ? [[key, icon] as const] : [])),
);

/**
 * Gives a project's stored Work board the icons its phases were drawn with before icons were data.
 * Only a phase with no icon whose key Work's seed has gets one: a person's pick stays, and a phase
 * the project added draws the default for its kind.
 */
export function migrateWorkPhaseIcons(board: StoredBoardRecord): ReturnType<StoredBoardMigration['migrate']> {
  const filled: string[] = [];
  const phases = board.phases.map((record): StoredPhaseInput => {
    const phase = toInput(record);
    const icon = WORK_SEED_ICONS.get(phase.key);
    if (phase.icon || !icon) return phase;
    filled.push(`${phase.key}.icon`);
    return { ...phase, icon: { ...icon } };
  });
  if (filled.length === 0) return undefined;
  return { board: { name: board.name, description: board.description, icon: board.icon, phases }, filled };
}

export const WORK_PHASE_ICONS_MIGRATION: StoredBoardMigration = {
  key: 'work-phase-icons-v1',
  boardKey: workBoard.id,
  migrate: board => migrateWorkPhaseIcons(board),
};

/** Skills Factory ships for Work's Review, which publish their verdict through its exit tool. */
const REVIEW_EXIT_SKILLS = new Set(['factory-review', 'factory-gitlab-review']);

/**
 * Ends a stored Work board's Review with the published review, as Work's own does: its review
 * tool becomes the exit tool, and requested changes on a pull request Factory didn't open keep the
 * card in Review. Only a Review still as Factory wrote it changes: run by Factory's review skill,
 * granted the review tool, with no exit tool and exactly its approve and request-changes outcomes.
 */
export function migrateWorkReviewExit(board: StoredBoardRecord): ReturnType<StoredBoardMigration['migrate']> {
  const filled: string[] = [];
  const phases = board.phases.map((record): StoredPhaseInput => {
    const phase = toInput(record);
    if (phase.key !== 'pr-review' || phase.kind !== 'working' || phase.exitTool) return phase;
    if (phase.runner?.context !== REVIEW_CONTEXT || !REVIEW_EXIT_SKILLS.has(phase.runner.skill ?? '')) return phase;
    if (!phase.tools?.includes(REVIEW_CHANGE_REQUEST_TOOL)) return phase;
    const outcomes = phase.outcomes ?? [];
    const as = (key: string, to: string) => outcomes.some(outcome => outcome.key === key && outcome.to === to);
    if (
      outcomes.length !== 2 ||
      !as(REVIEW_EXIT_OUTCOMES.approve, phase.key) ||
      !as(REVIEW_EXIT_OUTCOMES.requestChanges, 'execute')
    ) {
      return phase;
    }
    filled.push('pr-review.exitTool', 'pr-review.outcomes');
    return {
      ...phase,
      exitTool: { id: REVIEW_CHANGE_REQUEST_TOOL },
      outcomes: [
        ...outcomes,
        { key: REVIEW_EXIT_OUTCOMES.authorChanges, label: 'Changes requested from the author', to: phase.key },
      ],
    };
  });
  if (filled.length === 0) return undefined;
  return { board: { name: board.name, description: board.description, icon: board.icon, phases }, filled };
}

export const WORK_REVIEW_EXIT_MIGRATION: StoredBoardMigration = {
  key: 'work-review-exit-v1',
  boardKey: workBoard.id,
  migrate: board => migrateWorkReviewExit(board),
};

/** The board migrations each project gets once, in order. */
export const BOARD_MIGRATIONS: readonly StoredBoardMigration[] = [
  WORK_PHASE_RUNNERS_MIGRATION,
  SELF_REVIEW_MIGRATION,
  AUTO_RUN_MIGRATION,
  WORK_PHASE_OUTCOMES_MIGRATION,
  REVIEW_OUTCOMES_MIGRATION,
  WORK_REVIEW_TOOLS_MIGRATION,
  WORK_BUILD_HAND_OFF_MIGRATION,
  WORK_PHASE_ICONS_MIGRATION,
  WORK_REVIEW_EXIT_MIGRATION,
];
