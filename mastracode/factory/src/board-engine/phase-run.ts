import { createHash } from 'node:crypto';
import { z } from 'zod';

import { boardForWorkItem, CHANGE_REQUEST_AUTHOR_METADATA_KEY, REVIEW_CONTEXT } from '../boards/index.js';
import type { BoardPhase, BoardRegistry } from '../boards/index.js';
import { toBoardSource } from '../boards/project-boards.js';
import type { Card } from '../storage/domains/work-items/base.js';
import type { FactoryBoardEngineContext, FactoryPhaseRun } from './engine.js';

/** How many attempts a phase gets while its runs end without finishing it, failed attempts included. */
const MAX_UNFINISHED_ATTEMPTS = 2;

/**
 * A card as a run of its phase found it, to tell at the run's end whether the phase was worked.
 * Keys, ids and a digest only, never what the card says.
 */
export const phaseRunStartSchema = z.object({
  runKey: z.string(),
  attempt: z.number().int(),
  revision: z.number().int(),
  /** Digest of everything on the card that a phase's work can change. */
  contents: z.string(),
  changeRequestCardIds: z.array(z.string()),
});
export type PhaseRunStart = z.infer<typeof phaseRunStartSchema>;

type PhaseRunContext = Pick<FactoryBoardEngineContext, 'workItems' | 'boards'>;

/**
 * The card as `run` finds it. Undefined when the run's end says nothing of the phase's: the phase
 * names neither a goal nor an exit tool, or the run doesn't work it (another role, another skill).
 */
export async function phaseRunStart(
  context: PhaseRunContext,
  run: FactoryPhaseRun,
): Promise<PhaseRunStart | undefined> {
  const worked = await phaseWorkedBy(context, run);
  if (!worked) return undefined;
  const { card, phase } = worked;
  const runsAnotherSkill = run.skillName !== undefined && run.skillName !== (phase.runner.skill ?? null);
  if (runsAnotherSkill) return undefined;
  return {
    runKey: run.runKey,
    attempt: run.attempt,
    revision: card.revision,
    contents: phaseWorkDigest(card),
    changeRequestCardIds: (await changeRequestCards(context, card)).map(linked => linked.id),
  };
}

/** Whether `start` was recorded for this very attempt: the late end of an earlier one has none. */
export function isStartOf(start: PhaseRunStart | undefined, run: FactoryPhaseRun): start is PhaseRunStart {
  return start?.runKey === run.runKey && start.attempt === run.attempt;
}

/**
 * Whether a run that reported no outcome left its phase unfinished. It did not when the card changed
 * since it started (a move to another phase included), or when its change request is reviewed on a
 * card of its own.
 */
export async function leftPhaseUnfinished(
  context: PhaseRunContext,
  start: PhaseRunStart | undefined,
  run: FactoryPhaseRun,
): Promise<boolean> {
  if (!isStartOf(start, run)) return false;
  const worked = await phaseWorkedBy(context, run);
  if (!worked) return false;
  const { card, boards } = worked;
  const changedCard = card.revision !== start.revision && phaseWorkDigest(card) !== start.contents;
  if (changedCard) return false;
  const opened = (await changeRequestCards(context, card)).filter(
    linked => !start.changeRequestCardIds.includes(linked.id),
  );
  return !opened.some(linked => isInReview(boards, linked));
}

/** Whether a phase that `run` left unfinished gets another run. */
export function phaseRunsAgain(run: FactoryPhaseRun): boolean {
  return run.attempt < MAX_UNFINISHED_ATTEMPTS;
}

type WorkingPhase = Extract<BoardPhase<string>, { kind: 'working' }>;

/** The card, with the phase it sits in, when the run's role works that phase and the phase names how it ends. */
async function phaseWorkedBy(
  { workItems, boards: source }: PhaseRunContext,
  run: FactoryPhaseRun,
): Promise<{ card: Card; phase: WorkingPhase; boards: BoardRegistry } | undefined> {
  const card = await workItems.get({ orgId: run.orgId, id: run.workItemId });
  if (card?.stages.length !== 1) return undefined;
  const boards = await toBoardSource(source).load(run);
  const phase = boards.get(boardForWorkItem(card))?.phases[card.stages[0]!];
  if (phase?.kind !== 'working' || phase.runner.context !== run.role) return undefined;
  return phase.runner.goal || phase.exitTool ? { card, phase, boards } : undefined;
}

/**
 * A push records which session authors the card's change request; that write is bookkeeping, not the
 * phase's work, so a run that only pushed and ended without an outcome is still run again.
 */
function phaseWorkDigest(card: Card): string {
  const { [CHANGE_REQUEST_AUTHOR_METADATA_KEY]: _author, ...metadata } = card.metadata ?? {};
  const { revision: _revision, updatedAt: _updatedAt, changedAt: _changedAt, ...rest } = card;
  return createHash('sha256')
    .update(JSON.stringify({ ...rest, metadata }))
    .digest('hex');
}

/** The cards holding a pull request the card's work opened. */
async function changeRequestCards({ workItems }: PhaseRunContext, card: Card): Promise<Card[]> {
  const linked = await workItems.listLinked({ item: card, limit: 100 });
  return linked.filter(
    ({ parentWorkItemId, externalSource }) =>
      parentWorkItemId === card.id &&
      externalSource?.integrationId === 'github' &&
      externalSource.type === 'pull-request',
  );
}

function isInReview(boards: BoardRegistry, card: Card): boolean {
  const phase = card.stages.length === 1 ? boards.get(boardForWorkItem(card))?.phases[card.stages[0]!] : undefined;
  return phase?.kind === 'working' && phase.runner.context === REVIEW_CONTEXT;
}
