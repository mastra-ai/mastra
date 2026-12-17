import { CARD_RUN_STATES } from '@internal/factory-contract';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { phaseRunStartSchema } from './phase-run.js';

export const FACTORY_BOARD_WORKFLOW_ID = 'factory-board';

const RUN_ID_PREFIX = `${FACTORY_BOARD_WORKFLOW_ID}:`;

/** One card's run: its id is the card's, so any caller finds it without a lookup. */
export function boardRunId(workItemId: string): string {
  return `${RUN_ID_PREFIX}${workItemId}`;
}

/** The wire's run states, so what the engine records is what the card detail route answers. */
export const FACTORY_CARD_STEP_STATES = CARD_RUN_STATES;

/** How many run ends a card's run remembers; a telling that comes later than this many others is rare. */
export const COUNTED_RUN_ENDS = 8;

/** How many moves a card's run remembers applying, so a move answered again isn't read as a new one. */
export const APPLIED_MOVES = 8;

/** How many failed attempts a card's run remembers, so an attempt told of again counts once. */
export const COUNTED_FAILURES = 8;

const runStateSchema = z.object({
  state: z.enum(FACTORY_CARD_STEP_STATES).optional(),
  phase: z.string().optional(),
  /** The board `phase` is on: another board's phase of the same name is another visit. */
  board: z.string().optional(),
  probes: z.number().int().nonnegative().optional(),
  lastOutcome: z.string().optional(),
  reason: z.string().optional(),
  /** Which attempt at running this phase failed last; a phase starts with none. */
  attempts: z.number().int().nonnegative().optional(),
  /** The key of the run decision the card's last move queued in this phase: a Stop of another run isn't its. */
  runKey: z.string().optional(),
  /** The card as the latest run of its phase found it, to tell at that run's end whether the phase was worked. */
  runStart: phaseRunStartSchema.optional(),
  /** The failure code that left the card needing attention, never its error text. */
  failure: z.string().optional(),
  /** When a `running` or `probing` card is looked at again if nothing else happened (epoch ms). */
  deadlineAt: z.number().int().nonnegative().optional(),
  /** A live probe past its deadline was given a running window once; past that one too, it is overdue. */
  probeExtended: z.boolean().optional(),
  /** The latest failed attempts heard (decision id and attempt), so telling of one again counts nothing. */
  countedFailures: z.array(z.string()).max(COUNTED_FAILURES).optional(),
  /** The latest run ends heard, so telling of one again counts nothing. */
  countedRunEnds: z.array(z.string()).max(COUNTED_RUN_ENDS).optional(),
  /** The board engine era the record was written in: one of an earlier era may miss what happened to the card since. */
  era: z.string().optional(),
  /** Ids of the latest transitions applied: the transition service answers a repeated request with the first one's result. */
  appliedMoves: z.array(z.string()).max(APPLIED_MOVES).optional(),
});

/**
 * What a card is doing, as its board run last recorded it: phase keys, counts and short reasons,
 * never a request or who made it. Empty until the run applied its first input.
 */
export type FactoryCardRunState = Omit<
  FactoryCardRunRecord,
  'countedRunEnds' | 'appliedMoves' | 'countedFailures' | 'board' | 'runKey' | 'runStart' | 'probeExtended' | 'era'
>;

/** Everything the run carries from one input to the next. */
export type FactoryCardRunRecord = z.infer<typeof runStateSchema>;

export interface FactoryBoardWorkflowDeps {
  /**
   * Applies the input the engine holds under `inputId` to the card the run belongs to, and
   * answers what the card is doing now. An id the engine doesn't hold for that card (a resume
   * Factory didn't make) applies nothing and answers nothing, which keeps the state as it was.
   */
  apply(inputId: string, workItemId: string, state: FactoryCardRunRecord): Promise<FactoryCardRunRecord | undefined>;
  /** How the workflow stores new runs (`1` or `2`). Defaults to `1`. @experimental */
  storageVersion?: 1 | 2;
}

/**
 * The board workflow: one run per card, a loop around one phase step. Each visit of the step
 * waits for an input, applies it to the card, and loops back to wait again, carrying what the
 * card is doing now.
 *
 * The run's card comes from its run id, and a resume carries only the input's id. The request
 * and its answer stay with the engine that asked, so a run started or resumed through Mastra's
 * workflow API can't move a card, and the run stores nothing of the card but its id and state, and
 * a digest of it as its phase's run found it.
 */
export function createFactoryBoardWorkflow(deps: FactoryBoardWorkflowDeps) {
  const phase = createStep({
    id: 'phase',
    inputSchema: runStateSchema,
    outputSchema: runStateSchema,
    resumeSchema: z.object({ inputId: z.uuid() }).strict(),
    suspendSchema: z.object({}),
    execute: async ({ runId, inputData, resumeData, suspend }) => {
      if (!resumeData?.inputId) return suspend({});
      if (!runId.startsWith(RUN_ID_PREFIX)) return inputData;
      return (await deps.apply(resumeData.inputId, runId.slice(RUN_ID_PREFIX.length), inputData)) ?? inputData;
    },
  });

  return createWorkflow({
    id: FACTORY_BOARD_WORKFLOW_ID,
    inputSchema: runStateSchema,
    outputSchema: runStateSchema,
    options: { storageVersion: deps.storageVersion ?? 1 },
  })
    .dountil(phase, async () => false)
    .commit();
}

export type FactoryBoardWorkflow = ReturnType<typeof createFactoryBoardWorkflow>;
