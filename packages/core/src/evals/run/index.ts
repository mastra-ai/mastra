import type { CoreMessage } from '@internal/ai-sdk-v4';
import type {
  Agent,
  AgentExecutionOptions,
  AgentMemoryOption,
  AiMessageType,
  UIMessageWithMetadata,
} from '../../agent';
import { isSupportedLanguageModel } from '../../agent/utils';
import { MastraError } from '../../error';
import { ConsoleLogger, LogLevel } from '../../logger';
import { validateAndSaveScore } from '../../mastra/hooks';
import type { ObservabilityContext } from '../../observability';
import { EntityType, resolveObservabilityContext } from '../../observability';
import type { RequestContext } from '../../request-context';
import type { MastraCompositeStore } from '../../storage';
import { loadStepResults } from '../../workflows/run-journal';
import type { WorkflowResult, WorkflowRunStartOptions } from '../../workflows/types';
import type { AnyWorkflow } from '../../workflows/workflow';
import { Workflow } from '../../workflows/workflow';
import type { MastraScorer } from '../base';
import { flushBeforeTraceRead } from '../flush-before-trace-read';
import { snapshotRequestContextForScore } from '../request-context-snapshot';
import { checkThresholdPassed, isScorerWithThreshold, validateThresholdConfig } from '../thresholds';
import type {
  ScorerEntry as ThresholdScorerEntry,
  ScorerWithThreshold as GenericScorerWithThreshold,
  ThresholdConfig,
} from '../thresholds';
import { extractTrajectory, extractTrajectoryFromTrace, extractWorkflowTrajectory } from '../types';
import type { Trajectory } from '../types';
import { ScoreAccumulator } from './scorerAccumulator';

export type { ThresholdConfig } from '../thresholds';

type WorkflowRunOptions = WorkflowRunStartOptions & {
  initialState?: any;
};

type AgentInputType = string | string[] | CoreMessage[] | AiMessageType[] | UIMessageWithMetadata[];

type RunEvalsDataItemBase = {
  groundTruth?: any;
  expectedTrajectory?: any;
  requestContext?: RequestContext;
  startOptions?: WorkflowRunOptions;
} & Partial<ObservabilityContext>;

/**
 * A single turn in a multi-turn conversation with optional per-turn assertions.
 * Per-turn gates/scorers evaluate ONLY that turn's input and output, so a broken
 * turn fails that turn instead of being averaged into a holistic score.
 */
export type EvalTurn = {
  /** The input sent to the agent for this turn. */
  input: AgentInputType;
  /** Gates that must score 1.0 for this turn. A failing turn gate fails the run. */
  gates?: MastraScorer<any, any, any, any>[];
  /** Scorers (optionally with thresholds) evaluated against this turn only. */
  scorers?: ScorerEntry[];
};

type RunEvalsDataItem<TTarget = unknown> = TTarget extends Agent
  ?
      | (RunEvalsDataItemBase & { input: AgentInputType; inputs?: never; turns?: never })
      | (RunEvalsDataItemBase & {
          input?: AgentInputType;
          /**
           * Multi-turn inputs. When provided, each entry is sent sequentially to the agent
           * on the same thread. Scorers see the accumulated output from all turns.
           * Only supported for Agent targets (not Workflows).
           */
          inputs: AgentInputType[];
          turns?: never;
        })
      | (RunEvalsDataItemBase & {
          input?: never;
          inputs?: never;
          /**
           * Multi-turn conversation with per-turn assertions. Each turn is sent sequentially
           * on the same thread; its `gates`/`scorers` evaluate only that turn's output.
           * Only supported for Agent targets (not Workflows).
           */
          turns: EvalTurn[];
        })
  : TTarget extends Workflow<any, any>
    ? RunEvalsDataItemBase & { input: any; inputs?: never; turns?: never }
    : RunEvalsDataItemBase & { input: unknown; inputs?: never; turns?: never };

type RunEvalsScorer = MastraScorer<any, any, any, any>;

export type WorkflowScorerConfig<TScorer = RunEvalsScorer> = {
  /** Scorers that evaluate the overall workflow input/output */
  workflow?: TScorer[];
  /** Scorers that evaluate individual workflow steps by step ID */
  steps?: Record<string, TScorer[]>;
  /** Scorers that evaluate the workflow's step execution trajectory */
  trajectory?: TScorer[];
};

export type AgentScorerConfig<TScorer = RunEvalsScorer> = {
  /** Scorers that evaluate the full agent input/output */
  agent?: TScorer[];
  /** Scorers that evaluate the agent's tool call trajectory */
  trajectory?: TScorer[];
};

/** A scorer with an associated pass/fail threshold. */
export type ScorerWithThreshold = GenericScorerWithThreshold<RunEvalsScorer>;

/** A scorer entry: either a bare scorer or one with a threshold. */
export type ScorerEntry = ThresholdScorerEntry<RunEvalsScorer>;

/** Result of a gate evaluation for a single data item. */
export type GateResult = {
  id: string;
  passed: boolean;
  score: number;
};

/** Verdict of an eval run. */
export type EvalVerdict = 'passed' | 'scored' | 'failed';

/** Per-turn assertion results, aggregated by turn index across data items. */
export type TurnResult = {
  /** Zero-based turn index within the conversation. */
  index: number;
  /** Per-gate results for this turn (averaged across data items). */
  gateResults?: GateResult[];
  /** Per-threshold-scorer results for this turn (averaged across data items). */
  thresholdResults?: Array<{ id: string; passed: boolean; averageScore: number; threshold: ThresholdConfig }>;
  /** Average bare-scorer scores for this turn, keyed by scorer id. */
  scores?: Record<string, number>;
};

/** Raw per-turn scoring for one data item, before cross-item aggregation. */
type ScoredTurn = {
  index: number;
  gates: Array<{ id: string; score: number }>;
  thresholds: Array<{ id: string; score: number; threshold: ThresholdConfig }>;
  scores: Array<{ id: string; score: number }>;
};
type ItemTurnResults = ScoredTurn[];

export type RunEvalsResult = {
  scores: Record<string, any>;
  summary: {
    totalItems: number;
    /**
     * Number of runs each scorer or gate declared not scorable, keyed by
     * scorer/gate id. Those runs are left out of `scores`, gate and threshold
     * averages, and the verdict. Present only when at least one run was
     * declared not scorable.
     */
    notScorable?: Record<string, number>;
  };
  /**
   * Present when at least one configured gate or threshold (top-level or
   * per-turn) produced a numeric result. Omitted when none did, including
   * when every assertion returned `notScorable()`.
   */
  verdict?: EvalVerdict;
  /** Per-gate results (averaged across all data items). */
  gateResults?: GateResult[];
  /** Per-threshold-scorer results (averaged across all data items). */
  thresholdResults?: Array<{ id: string; passed: boolean; averageScore: number; threshold: ThresholdConfig }>;
  /** Per-turn assertion results, present when any data item uses `turns` with gates/scorers. */
  turnResults?: TurnResult[];
};

/**
 * Agent execution options accepted by runEvals. Identical to the agent's own options
 * except `thread` is optional on `memory`: runEvals generates and injects a thread per
 * data item (multi-turn shares one thread across its turns), so callers only need to
 * supply a `resource` when they want a specific one — they don't have to pass a
 * placeholder thread that runEvals would immediately replace.
 */
type RunEvalsAgentOptions = Omit<
  AgentExecutionOptions<any>,
  'scorers' | 'returnScorerData' | 'requestContext' | 'memory'
> & {
  memory?: Omit<AgentMemoryOption, 'thread'> & { thread?: AgentMemoryOption['thread'] };
};

/**
 * Widest configuration accepted by `runEvals`, across all overloads.
 * Useful for typing helpers that forward their options to `runEvals`;
 * calling `runEvals` directly goes through the narrower per-target overloads.
 */
type RunEvalsBaseConfig<TTarget> = {
  data: RunEvalsDataItem<TTarget>[];
  gates?: MastraScorer<any, any, any, any>[];
  onItemComplete?: (params: {
    item: RunEvalsDataItem<TTarget>;
    targetResult: any;
    scorerResults: any;
  }) => void | Promise<void>;
  concurrency?: number;
};

/** Agent-targeted `runEvals` configuration: agent-compatible data, scorers and execution options only. */
export type RunEvalsAgentConfig = RunEvalsBaseConfig<Agent> & {
  target: Agent;
  scorers?: ScorerEntry[] | MastraScorer<any, any, any, any>[] | AgentScorerConfig;
  targetOptions?: RunEvalsAgentOptions;
};

/** Workflow-targeted `runEvals` configuration: workflow-compatible data, scorers and run options only. */
export type RunEvalsWorkflowConfig = RunEvalsBaseConfig<Workflow> & {
  target: Workflow;
  scorers?: ScorerEntry[] | MastraScorer<any, any, any, any>[] | WorkflowScorerConfig;
  targetOptions?: WorkflowRunOptions;
};

export type RunEvalsConfig = RunEvalsAgentConfig | RunEvalsWorkflowConfig;

/** Widened implementation-only config so the narrower public overloads stay compatible. */
type RunEvalsAnyConfig = {
  data: RunEvalsDataItem<any>[];
  scorers?: ScorerEntry[] | MastraScorer<any, any, any, any>[] | WorkflowScorerConfig | AgentScorerConfig;
  target: Agent | Workflow;
  gates?: MastraScorer<any, any, any, any>[];
  targetOptions?: RunEvalsAgentOptions | WorkflowRunOptions;
  onItemComplete?: (params: {
    item: RunEvalsDataItem<any>;
    targetResult: any;
    scorerResults: any;
  }) => void | Promise<void>;
  concurrency?: number;
};

// Agent with gates (scorers optional) — gate-only runs are allowed
export function runEvals<TAgent extends Agent>(config: {
  data: RunEvalsDataItem<TAgent>[];
  /** Gates: scorers that must score 1.0 for the run to pass. */
  gates: MastraScorer<any, any, any, any>[];
  scorers?: ScorerEntry[];
  target: TAgent;
  targetOptions?: RunEvalsAgentOptions;
  onItemComplete?: (params: {
    item: RunEvalsDataItem<TAgent>;
    targetResult: Awaited<ReturnType<Agent['generate']>>;
    scorerResults: Record<string, any>; // Flat structure: { scorerName: result }
  }) => void | Promise<void>;
  concurrency?: number;
}): Promise<RunEvalsResult>;

// Agent with scorers array (gates optional)
export function runEvals<TAgent extends Agent>(config: {
  data: RunEvalsDataItem<TAgent>[];
  scorers: ScorerEntry[];
  target: TAgent;
  /** Gates: scorers that must score 1.0 for the run to pass. */
  gates?: MastraScorer<any, any, any, any>[];
  targetOptions?: RunEvalsAgentOptions;
  onItemComplete?: (params: {
    item: RunEvalsDataItem<TAgent>;
    targetResult: Awaited<ReturnType<Agent['generate']>>;
    scorerResults: Record<string, any>; // Flat structure: { scorerName: result }
  }) => void | Promise<void>;
  concurrency?: number;
}): Promise<RunEvalsResult>;

// Workflow with scorers array
export function runEvals<TWorkflow extends AnyWorkflow>(config: {
  data: RunEvalsDataItem<TWorkflow>[];
  scorers: ScorerEntry[];
  target: TWorkflow;
  /** Gates: scorers that must score 1.0 for the run to pass. */
  gates?: MastraScorer<any, any, any, any>[];
  targetOptions?: WorkflowRunOptions;
  onItemComplete?: (params: {
    item: RunEvalsDataItem<TWorkflow>;
    targetResult: WorkflowResult<any, any, any, any>;
    scorerResults: Record<string, any>; // Flat structure: { scorerName: result }
  }) => void | Promise<void>;
  concurrency?: number;
}): Promise<RunEvalsResult>;

// Workflow with workflow configuration
export function runEvals<TWorkflow extends AnyWorkflow>(config: {
  data: RunEvalsDataItem<TWorkflow>[];
  scorers: WorkflowScorerConfig;
  target: TWorkflow;
  /** Gates: scorers that must score 1.0 for the run to pass. */
  gates?: MastraScorer<any, any, any, any>[];
  targetOptions?: WorkflowRunOptions;
  onItemComplete?: (params: {
    item: RunEvalsDataItem<TWorkflow>;
    targetResult: WorkflowResult<any, any, any, any>;
    scorerResults: {
      workflow?: Record<string, any>;
      steps?: Record<string, Record<string, any>>;
      trajectory?: Record<string, any>;
    };
  }) => void | Promise<void>;
  concurrency?: number;
}): Promise<RunEvalsResult>;

// Agent with per-turn assertions only: every item uses `turns`, so top-level gates and scorers are optional
export function runEvals<TAgent extends Agent>(config: {
  data: (RunEvalsDataItem<TAgent> & { turns: EvalTurn[] })[];
  /** Gates: scorers that must score 1.0 for the run to pass. */
  gates?: MastraScorer<any, any, any, any>[];
  scorers?: ScorerEntry[];
  target: TAgent;
  targetOptions?: RunEvalsAgentOptions;
  onItemComplete?: (params: {
    item: RunEvalsDataItem<TAgent>;
    targetResult: Awaited<ReturnType<Agent['generate']>>;
    scorerResults: Record<string, any>; // Flat structure: { scorerName: result }
  }) => void | Promise<void>;
  concurrency?: number;
}): Promise<RunEvalsResult>;

// Agent with agent scorer configuration (agent-level + trajectory scorers)
export function runEvals<TAgent extends Agent>(config: {
  data: RunEvalsDataItem<TAgent>[];
  scorers: AgentScorerConfig;
  target: TAgent;
  /** Gates: scorers that must score 1.0 for the run to pass. */
  gates?: MastraScorer<any, any, any, any>[];
  targetOptions?: RunEvalsAgentOptions;
  onItemComplete?: (params: {
    item: RunEvalsDataItem<TAgent>;
    targetResult: Awaited<ReturnType<Agent['generate']>>;
    scorerResults: {
      agent?: Record<string, any>;
      trajectory?: Record<string, any>;
    };
  }) => void | Promise<void>;
  concurrency?: number;
}): Promise<RunEvalsResult>;

export async function runEvals(config: RunEvalsAnyConfig): Promise<RunEvalsResult> {
  const { data, scorers = [], gates, target, targetOptions, onItemComplete, concurrency = 1 } = config;

  // Normalize ScorerEntry[] into bare scorers + threshold metadata
  const { bareScorers, thresholdMap } = normalizeScorerEntries(scorers);

  validateEvalsInputs(data, bareScorers, target, gates);

  let totalItems = 0;
  const scoreAccumulator = new ScoreAccumulator();

  // Track gate scores per gate across all items
  const gateScoresByGateId: Record<string, number[]> = {};
  if (gates) {
    for (const gate of gates) {
      gateScoresByGateId[gate.id] = [];
    }
  }

  // Track threshold scorer scores across items
  const thresholdScoresByScorerID: Record<string, number[]> = {};
  for (const scorerId of thresholdMap.keys()) {
    thresholdScoresByScorerID[scorerId] = [];
  }

  // Per-turn assertion results, collected per data item then aggregated by turn index.
  const perItemTurnResults: ItemTurnResults[] = [];

  // Runs a scorer or gate declared not scorable, keyed by id. They are left
  // out of every average and the verdict, and reported in `summary`.
  const notScorableCounts: Record<string, number> = {};
  const countNotScorable = (id: string) => {
    notScorableCounts[id] = (notScorableCounts[id] ?? 0) + 1;
  };

  // Get storage from target's Mastra instance if available
  // Agent uses getMastraInstance(), Workflow uses .mastra getter
  const mastra = (target as any).getMastraInstance?.() || (target as any).mastra;
  const storage = mastra?.getStorage();

  if (!mastra) {
    runEvalsLogger.warn(
      `Target "${target.id}" is not registered with a Mastra instance. ` +
        'Registry lookups (mastra.getAgent(), mastra.getWorkflow(), .agent("id")), score persistence, and trace-based trajectories are unavailable. ' +
        'Pass mastra.getAgent("id") or mastra.getWorkflow("id") as the target instead of importing it directly.',
    );
  }

  const pMap = (await import('p-map')).default;
  await pMap(
    data,
    async (item: RunEvalsDataItem<any>) => {
      const targetResult = await executeTarget(target, item, targetOptions);

      // Store the trace before gates and scorers read it, and before each
      // scorer's addScore() looks it up.
      await flushBeforeTraceRead(mastra, targetResult.traceId);

      // Run gates first
      if (gates) {
        // A scorer created with `type: 'trajectory'` is typed by
        // `ScorerTypeShortcuts` as receiving `output: Trajectory`, and the
        // `scorers.trajectory` branch below honours that. Gates must too, or a
        // trajectory scorer used as a gate is handed a shape its own type says
        // it will not receive. Extract once per item, only when needed.
        const gateTrajectory = gates.some(gate => gate.type === 'trajectory')
          ? await resolveTrajectory(
              mastra,
              targetResult.traceId,
              targetResult.spanId,
              targetResult.scoringData,
              isWorkflow(target),
            )
          : undefined;

        for (const gate of gates) {
          const isTrajectoryGate = gate.type === 'trajectory';
          try {
            const gateScore = await gate.run({
              input: targetResult.scoringData?.input,
              output: isTrajectoryGate ? gateTrajectory : targetResult.scoringData?.output,
              groundTruth: item.groundTruth,
              ...(isTrajectoryGate ? { expectedTrajectory: item.expectedTrajectory } : {}),
              requestContext: item.requestContext,
              scoreSource: 'experiment',
              targetScope: isTrajectoryGate ? 'trajectory' : 'span',
              targetEntityType: targetResult.entityType,
              targetTraceId: targetResult.traceId,
              targetSpanId: targetResult.spanId,
            });
            if (gateScore.notScorable) {
              countNotScorable(gate.id);
            } else {
              gateScoresByGateId[gate.id]!.push(gateScore.score as number);
            }
          } catch (error) {
            // Gate failure = score 0. The contract stays, but the cause is
            // logged so a broken scorer is distinguishable from a real 0.
            warnGateFailure(mastra, gate.id, error);
            gateScoresByGateId[gate.id]!.push(0);
          }
        }
      }

      const scorerResults = await runScorers(bareScorers, targetResult, item, mastra);
      scoreAccumulator.addScores(scorerResults);

      // Track threshold scores. A not-scorable result has no `score` key and
      // is left out of the threshold average.
      for (const [scorerId] of thresholdMap) {
        const result = scorerResults[scorerId];
        if (result && typeof result === 'object' && 'score' in result) {
          thresholdScoresByScorerID[scorerId]!.push(result.score);
        }
      }

      // Run per-turn gates/scorers against each turn's own input/output.
      const perTurn = (targetResult as { perTurn?: PerTurnRecord[] }).perTurn;
      const turns = (item as { turns?: EvalTurn[] }).turns;
      if (Array.isArray(perTurn) && Array.isArray(turns)) {
        const itemTurnResults: ItemTurnResults = [];
        for (let ti = 0; ti < turns.length; ti++) {
          const record = perTurn[ti];
          if (!record) continue;
          const { rawResults, notScorable, ...scored } = await scoreTurn(turns[ti]!, record, item, mastra);
          itemTurnResults.push({ index: ti, ...scored });
          notScorable.forEach(countNotScorable);

          if (storage) {
            for (const [scorerId, scoreResult] of Object.entries(rawResults)) {
              await saveSingleScore({
                storage,
                scoreResult,
                scorerId,
                entityId: target.id,
                entityType: 'AGENT',
                mastra,
                target,
                item,
                turn: {
                  index: ti,
                  traceId: record.traceId,
                  spanId: record.spanId,
                  threadId: record.threadId,
                },
              });
            }
          }
        }
        perItemTurnResults.push(itemTurnResults);
      }

      // Save scores to storage if available
      if (storage) {
        await saveScoresToStorage({
          storage,
          scorerResults,
          target,
          item,
          mastra,
        });
      }

      if (onItemComplete) {
        await onItemComplete({
          item,
          targetResult: targetResult as any,
          scorerResults: scorerResults as any,
        });
      }

      totalItems++;
    },
    { concurrency },
  );

  for (const [scorerId, count] of Object.entries(scoreAccumulator.getNotScorableCounts())) {
    notScorableCounts[scorerId] = (notScorableCounts[scorerId] ?? 0) + count;
  }

  const result: RunEvalsResult = {
    scores: scoreAccumulator.getAverageScores(),
    summary: {
      totalItems,
      ...(Object.keys(notScorableCounts).length > 0 ? { notScorable: notScorableCounts } : {}),
    },
  };

  // Aggregate per-turn assertions (by turn index across data items).
  const turnAggregate = perItemTurnResults.length > 0 ? aggregateTurnResults(perItemTurnResults) : undefined;
  if (turnAggregate && turnAggregate.turnResults.length > 0) {
    result.turnResults = turnAggregate.turnResults;
  }

  // Compute gate/threshold results. Verdict is set only when at least one
  // assertion produced a numeric score (skip ≠ pass and skip ≠ fail).
  const hasGates = !!gates && gates.length > 0;
  const hasThresholds = thresholdMap.size > 0;
  const hasTurnGates = turnAggregate?.hasTurnGates ?? false;
  const hasTurnThresholds = turnAggregate?.hasTurnThresholds ?? false;

  let allGatesPassed = true;
  let allThresholdsPassed = true;

  if (hasGates) {
    const gateResults: GateResult[] = [];
    for (const gate of gates) {
      const scores = gateScoresByGateId[gate.id]!;
      // A gate that declared every run not scorable has no evidence either
      // way. It is reported in `summary.notScorable` and left out of the verdict.
      if (scores.length === 0 && notScorableCounts[gate.id]) continue;
      const avgScore = average(scores);
      const passed = avgScore >= 1.0;
      if (!passed) allGatesPassed = false;
      gateResults.push({ id: gate.id, passed, score: avgScore });
    }
    if (gateResults.length > 0) result.gateResults = gateResults;
  }

  if (hasThresholds) {
    const thresholdResults: Array<{
      id: string;
      passed: boolean;
      averageScore: number;
      threshold: ThresholdConfig;
    }> = [];
    for (const [scorerId, threshold] of thresholdMap) {
      const scores = thresholdScoresByScorerID[scorerId]!;
      if (scores.length === 0 && notScorableCounts[scorerId]) continue;
      const averageScore = average(scores);
      const passed = checkThresholdPassed(averageScore, threshold);
      if (!passed) allThresholdsPassed = false;
      thresholdResults.push({ id: scorerId, passed, averageScore, threshold });
    }
    if (thresholdResults.length > 0) result.thresholdResults = thresholdResults;
  }

  if (turnAggregate) {
    if (hasTurnGates && !turnAggregate.turnGatesPassed) allGatesPassed = false;
    if (hasTurnThresholds && !turnAggregate.turnThresholdsPassed) allThresholdsPassed = false;
  }

  const hasNumericAssertions =
    (result.gateResults?.length ?? 0) > 0 ||
    (result.thresholdResults?.length ?? 0) > 0 ||
    hasTurnGates ||
    hasTurnThresholds;

  if (hasNumericAssertions) {
    if (!allGatesPassed) {
      result.verdict = 'failed';
    } else if (!allThresholdsPassed) {
      result.verdict = 'scored';
    } else {
      result.verdict = 'passed';
    }
  }

  return result;
}

/**
 * Resolves the `Trajectory` a trajectory-typed scorer expects, using the same
 * precedence as the `scorers.trajectory` branch: the hierarchical trace when a
 * trace store and id are available, otherwise flat extraction from the output
 * messages.
 */
async function resolveTrajectory(
  mastra: any,
  traceId: string | undefined,
  spanId: string | undefined,
  scoringData: { output?: any; stepResults?: any; stepExecutionPath?: string[] } | undefined,
  isWorkflowTarget: boolean,
): Promise<Trajectory> {
  const traceTrajectory = await extractTrajectoryFromTraceStore(mastra, traceId, spanId);
  if (traceTrajectory) return traceTrajectory;

  // A workflow's `scoringData.output` is the workflow's own result, not an
  // iterable of agent messages, so it must be reconstructed from step results —
  // the same fallback the workflow branch of `scorers.trajectory` uses.
  if (isWorkflowTarget) {
    const stepResults = scoringData?.stepResults;
    return stepResults ? extractWorkflowTrajectory(stepResults, scoringData?.stepExecutionPath) : { steps: [] };
  }

  const rawOutput = scoringData?.output;
  return rawOutput ? extractTrajectory(rawOutput) : { steps: [] };
}

/**
 * A gate that throws still scores 0 — that contract is deliberate and pinned by
 * tests. Logging the cause is what makes a broken or misconfigured scorer
 * distinguishable from a gate that legitimately scored 0.
 */
function warnGateFailure(mastra: any, gateId: string, error: unknown): void {
  mastra?.getLogger?.()?.warn?.(`Gate "${gateId}" threw and was scored 0:`, error);
}

function average(scores: number[]): number {
  return scores.length > 0 ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
}

/**
 * Scores a single turn against only its own input/output. Gates that throw score 0
 * (consistent with top-level gate handling); per-turn scorer errors propagate.
 * Gates and scorers that declare the turn not scorable are listed in
 * `notScorable` and contribute nothing else.
 */
async function scoreTurn(
  turn: EvalTurn,
  record: PerTurnRecord,
  item: RunEvalsDataItem<any>,
  mastra?: any,
): Promise<Omit<ScoredTurn, 'index'> & { rawResults: Record<string, any>; notScorable: string[] }> {
  const gates: Array<{ id: string; score: number }> = [];
  const thresholds: Array<{ id: string; score: number; threshold: ThresholdConfig }> = [];
  const scores: Array<{ id: string; score: number }> = [];
  const rawResults: Record<string, any> = {};
  const notScorable: string[] = [];

  if (turn.gates) {
    // Same trajectory contract as the top-level gate loop above.
    const gateTrajectory = turn.gates.some(gate => gate.type === 'trajectory')
      ? // Per-turn records are produced only by the agent turn runner, never by
        // `executeWorkflow`, so the agent fallback is the only reachable one here.
        await resolveTrajectory(mastra, record.traceId, record.spanId, { output: record.output }, false)
      : undefined;

    for (const gate of turn.gates) {
      const isTrajectoryGate = gate.type === 'trajectory';
      let score = 0;
      try {
        const gateScore = await gate.run({
          input: record.input,
          output: isTrajectoryGate ? gateTrajectory : record.output,
          groundTruth: item.groundTruth,
          ...(isTrajectoryGate ? { expectedTrajectory: item.expectedTrajectory } : {}),
          requestContext: item.requestContext,
          scoreSource: 'experiment',
          targetScope: isTrajectoryGate ? 'trajectory' : 'span',
          targetEntityType: record.entityType,
          targetTraceId: record.traceId,
          targetSpanId: record.spanId,
        });
        if (gateScore.notScorable) {
          notScorable.push(gate.id);
          continue;
        }
        score = gateScore.score as number;
        rawResults[gate.id] = gateScore;
      } catch (error) {
        warnGateFailure(mastra, gate.id, error);
        score = 0;
      }
      gates.push({ id: gate.id, score });
    }
  }

  if (turn.scorers && turn.scorers.length > 0) {
    const { bareScorers, thresholdMap } = normalizeScorerEntries(turn.scorers);
    for (const scorer of bareScorers as MastraScorer<any, any, any, any>[]) {
      const scoreResult = await scorer.run({
        input: record.input,
        output: record.output,
        groundTruth: item.groundTruth,
        requestContext: item.requestContext,
        scoreSource: 'experiment',
        targetScope: 'span',
        targetEntityType: record.entityType,
        targetTraceId: record.traceId,
        targetSpanId: record.spanId,
      });
      if (scoreResult.notScorable) {
        notScorable.push(scorer.id);
        continue;
      }
      const score = scoreResult.score as number;
      scores.push({ id: scorer.id, score });
      rawResults[scorer.id] = scoreResult;
      const threshold = thresholdMap.get(scorer.id);
      if (threshold !== undefined) {
        thresholds.push({ id: scorer.id, score, threshold });
      }
    }
  }

  return { gates, thresholds, scores, rawResults, notScorable };
}

/** Aggregates per-item turn results by turn index, averaging scores across items. */
function aggregateTurnResults(perItemTurnResults: ItemTurnResults[]): {
  turnResults: TurnResult[];
  turnGatesPassed: boolean;
  turnThresholdsPassed: boolean;
  hasTurnGates: boolean;
  hasTurnThresholds: boolean;
} {
  type Bucket = {
    gates: Map<string, number[]>;
    thresholds: Map<string, { scores: number[]; threshold: ThresholdConfig }>;
    scores: Map<string, number[]>;
  };
  const byIndex = new Map<number, Bucket>();

  for (const itemTurns of perItemTurnResults) {
    for (const turn of itemTurns) {
      let bucket = byIndex.get(turn.index);
      if (!bucket) {
        bucket = { gates: new Map(), thresholds: new Map(), scores: new Map() };
        byIndex.set(turn.index, bucket);
      }
      for (const g of turn.gates) {
        const arr = bucket.gates.get(g.id) ?? [];
        arr.push(g.score);
        bucket.gates.set(g.id, arr);
      }
      for (const th of turn.thresholds) {
        const existing = bucket.thresholds.get(th.id);
        if (existing) existing.scores.push(th.score);
        else bucket.thresholds.set(th.id, { scores: [th.score], threshold: th.threshold });
      }
      for (const s of turn.scores) {
        const arr = bucket.scores.get(s.id) ?? [];
        arr.push(s.score);
        bucket.scores.set(s.id, arr);
      }
    }
  }

  let turnGatesPassed = true;
  let turnThresholdsPassed = true;
  let hasTurnGates = false;
  let hasTurnThresholds = false;
  const turnResults: TurnResult[] = [];

  for (const index of [...byIndex.keys()].sort((a, b) => a - b)) {
    const bucket = byIndex.get(index)!;
    const turnResult: TurnResult = { index };

    if (bucket.gates.size > 0) {
      hasTurnGates = true;
      turnResult.gateResults = [];
      for (const [id, gateScores] of bucket.gates) {
        const score = average(gateScores);
        const passed = score >= 1.0;
        if (!passed) turnGatesPassed = false;
        turnResult.gateResults.push({ id, passed, score });
      }
    }

    if (bucket.thresholds.size > 0) {
      hasTurnThresholds = true;
      turnResult.thresholdResults = [];
      for (const [id, { scores: thresholdScores, threshold }] of bucket.thresholds) {
        const averageScore = average(thresholdScores);
        const passed = checkThresholdPassed(averageScore, threshold);
        if (!passed) turnThresholdsPassed = false;
        turnResult.thresholdResults.push({ id, passed, averageScore, threshold });
      }
    }

    if (bucket.scores.size > 0) {
      turnResult.scores = {};
      for (const [id, scorerScores] of bucket.scores) {
        turnResult.scores[id] = average(scorerScores);
      }
    }

    turnResults.push(turnResult);
  }

  return { turnResults, turnGatesPassed, turnThresholdsPassed, hasTurnGates, hasTurnThresholds };
}

function normalizeScorerEntries(
  scorers: ScorerEntry[] | MastraScorer<any, any, any, any>[] | WorkflowScorerConfig | AgentScorerConfig,
): {
  bareScorers: MastraScorer<any, any, any, any>[] | WorkflowScorerConfig | AgentScorerConfig;
  thresholdMap: Map<string, ThresholdConfig>;
} {
  const thresholdMap = new Map<string, ThresholdConfig>();

  // Non-array configs (WorkflowScorerConfig / AgentScorerConfig) pass through unchanged
  if (!Array.isArray(scorers)) {
    return { bareScorers: scorers, thresholdMap };
  }

  const bareScorers: MastraScorer<any, any, any, any>[] = [];
  for (const entry of scorers) {
    if (isScorerWithThreshold(entry)) {
      validateThresholdConfig(entry.threshold, entry.scorer.id);
      bareScorers.push(entry.scorer);
      thresholdMap.set(entry.scorer.id, entry.threshold);
    } else {
      bareScorers.push(entry);
    }
  }

  return { bareScorers, thresholdMap };
}

function isWorkflow(target: Agent | Workflow): target is Workflow {
  return target instanceof Workflow;
}

function isWorkflowScorerConfig(scorers: any): scorers is WorkflowScorerConfig {
  return (
    typeof scorers === 'object' &&
    !Array.isArray(scorers) &&
    ('workflow' in scorers || 'steps' in scorers || ('trajectory' in scorers && !('agent' in scorers)))
  );
}

function isAgentScorerConfig(scorers: any): scorers is AgentScorerConfig {
  return (
    typeof scorers === 'object' &&
    !Array.isArray(scorers) &&
    ('agent' in scorers || ('trajectory' in scorers && !('workflow' in scorers) && !('steps' in scorers)))
  );
}

function validateEvalsInputs(
  data: RunEvalsDataItem<any>[],
  scorers: MastraScorer<any, any, any, any>[] | WorkflowScorerConfig | AgentScorerConfig,
  target: Agent | Workflow,
  gates?: MastraScorer<any, any, any, any>[],
): void {
  const hasGates = !!gates && gates.length > 0;
  if (data.length === 0) {
    throw new MastraError({
      domain: 'SCORER',
      id: 'RUN_EXPERIMENT_FAILED_NO_DATA_PROVIDED',
      category: 'USER',
      text: 'Failed to run experiment: Data array is empty',
    });
  }

  // Tracks whether any data item carries per-turn gates/scorers, which (like
  // top-level scorers/gates) satisfies the "at least one scorer or gate" rule.
  let hasAnyTurnAssertions = false;

  for (let i = 0; i < data.length; i++) {
    const item = data[i];
    if (!item || typeof item !== 'object' || (!('input' in item) && !('inputs' in item) && !('turns' in item))) {
      throw new MastraError({
        domain: 'SCORER',
        id: 'INVALID_DATA_ITEM',
        category: 'USER',
        text: `Invalid data item at index ${i}: must have 'input', 'inputs', or 'turns' property`,
      });
    }
    if ('inputs' in item) {
      if (!Array.isArray(item.inputs) || item.inputs.length === 0) {
        throw new MastraError({
          domain: 'SCORER',
          id: 'INVALID_DATA_ITEM',
          category: 'USER',
          text: `Invalid data item at index ${i}: 'inputs' must be a non-empty array`,
        });
      }
      if (isWorkflow(target)) {
        throw new MastraError({
          domain: 'SCORER',
          id: 'INVALID_DATA_ITEM',
          category: 'USER',
          text: `Invalid data item at index ${i}: 'inputs' is not supported for Workflow targets`,
        });
      }
    }
    if ('turns' in item) {
      if (isWorkflow(target)) {
        throw new MastraError({
          domain: 'SCORER',
          id: 'INVALID_DATA_ITEM',
          category: 'USER',
          text: `Invalid data item at index ${i}: 'turns' is not supported for Workflow targets`,
        });
      }
      if ('input' in item || 'inputs' in item) {
        throw new MastraError({
          domain: 'SCORER',
          id: 'INVALID_DATA_ITEM',
          category: 'USER',
          text: `Invalid data item at index ${i}: 'turns' cannot be combined with 'input' or 'inputs'`,
        });
      }
      const turns = (item as { turns?: unknown }).turns;
      if (!Array.isArray(turns) || turns.length === 0) {
        throw new MastraError({
          domain: 'SCORER',
          id: 'INVALID_DATA_ITEM',
          category: 'USER',
          text: `Invalid data item at index ${i}: 'turns' must be a non-empty array`,
        });
      }
      for (let t = 0; t < turns.length; t++) {
        const turn = turns[t];
        if (!turn || typeof turn !== 'object' || !('input' in turn)) {
          throw new MastraError({
            domain: 'SCORER',
            id: 'INVALID_DATA_ITEM',
            category: 'USER',
            text: `Invalid data item at index ${i}: turn ${t} must be an object with an 'input' property`,
          });
        }
        if (Array.isArray(turn.gates) && turn.gates.length > 0) {
          hasAnyTurnAssertions = true;
          warnDuplicateScorerIds(turn.gates, `data[${i}].turns[${t}].gates`);
        }
        if (Array.isArray(turn.scorers) && turn.scorers.length > 0) {
          hasAnyTurnAssertions = true;
          // Validate per-turn threshold bounds upfront so errors surface before execution.
          for (const entry of turn.scorers) {
            if (isScorerWithThreshold(entry)) {
              validateThresholdConfig(entry.threshold, entry.scorer.id);
            }
          }
          warnDuplicateScorerIds(
            (turn.scorers as ScorerEntry[]).map(entry => (isScorerWithThreshold(entry) ? entry.scorer : entry)),
            `data[${i}].turns[${t}].scorers`,
          );
        }
      }
    }
  }

  // Validate scorers
  if (Array.isArray(scorers)) {
    // Gate-only runs are valid: a non-empty gates array satisfies the
    // "at least one scorer" requirement even when scorers is empty.
    // Per-turn gates/scorers also satisfy it.
    if (scorers.length === 0 && !hasGates && !hasAnyTurnAssertions) {
      throw new MastraError({
        domain: 'SCORER',
        id: 'NO_SCORERS_PROVIDED',
        category: 'USER',
        text: 'At least one scorer or gate must be provided',
      });
    }
  } else if (isWorkflow(target) && isWorkflowScorerConfig(scorers)) {
    const hasScorers =
      (scorers.workflow && scorers.workflow.length > 0) ||
      (scorers.steps && Object.keys(scorers.steps).length > 0) ||
      (scorers.trajectory && scorers.trajectory.length > 0);

    if (!hasScorers) {
      throw new MastraError({
        domain: 'SCORER',
        id: 'NO_SCORERS_PROVIDED',
        category: 'USER',
        text: 'At least one workflow, step, or trajectory scorer must be provided',
      });
    }
  } else if (!isWorkflow(target) && isAgentScorerConfig(scorers)) {
    const hasScorers =
      (scorers.agent && scorers.agent.length > 0) || (scorers.trajectory && scorers.trajectory.length > 0);

    if (!hasScorers) {
      throw new MastraError({
        domain: 'SCORER',
        id: 'NO_SCORERS_PROVIDED',
        category: 'USER',
        text: 'At least one agent or trajectory scorer must be provided',
      });
    }
  } else if (!isWorkflow(target) && !Array.isArray(scorers) && !isAgentScorerConfig(scorers)) {
    throw new MastraError({
      domain: 'SCORER',
      id: 'INVALID_AGENT_SCORERS',
      category: 'USER',
      text: 'Agent scorers must be an array of scorers or an AgentScorerConfig',
    });
  }

  if (Array.isArray(scorers)) {
    warnDuplicateScorerIds(scorers, 'scorers');
  } else {
    if (scorers.trajectory) warnDuplicateScorerIds(scorers.trajectory, 'scorers.trajectory');
    if ('agent' in scorers && scorers.agent) warnDuplicateScorerIds(scorers.agent, 'scorers.agent');
    if ('workflow' in scorers && scorers.workflow) warnDuplicateScorerIds(scorers.workflow, 'scorers.workflow');
    if ('steps' in scorers && scorers.steps) {
      for (const [stepId, stepScorers] of Object.entries(scorers.steps)) {
        warnDuplicateScorerIds(stepScorers, `scorers.steps.${stepId}`);
      }
    }
  }
  if (gates) warnDuplicateScorerIds(gates, 'gates');
}

const runEvalsLogger = new ConsoleLogger({ name: 'runEvals', level: LogLevel.WARN });

/**
 * Results are keyed by scorer id, so entries sharing an id are combined into one
 * result (a later scorer overwrites the earlier one's score for an item;
 * gates pool their scores). Prebuilt factories accept `{ id }` to disambiguate.
 */
function warnDuplicateScorerIds(scorers: MastraScorer<any, any, any, any>[], field: string): void {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const scorer of scorers) {
    if (seen.has(scorer.id)) duplicates.add(scorer.id);
    seen.add(scorer.id);
  }
  for (const id of duplicates) {
    runEvalsLogger.warn(
      `Duplicate scorer id "${id}" in \`${field}\`. Results are keyed by id, so these entries are combined into a single result and a failure can't be attributed to one of them. ` +
        `Pass a unique id to the factory, e.g. createTrajectoryAccuracyScorerCode({ id: 'fetch-weather-ran', ... }).`,
    );
  }
}

async function executeTarget(
  target: Agent | Workflow,
  item: RunEvalsDataItem<any>,
  targetOptions?: RunEvalsAgentOptions | WorkflowRunOptions,
) {
  try {
    if (isWorkflow(target)) {
      return await executeWorkflow(target, item, targetOptions as WorkflowRunOptions);
    } else if (item.turns && Array.isArray(item.turns) && item.turns.length > 0) {
      return await executeAgentTurns(target, item, targetOptions as RunEvalsAgentOptions);
    } else if (item.inputs && Array.isArray(item.inputs) && item.inputs.length > 0) {
      return await executeAgentMultiTurn(target, item, targetOptions as RunEvalsAgentOptions);
    }
    return await executeAgent(target, item, targetOptions as RunEvalsAgentOptions);
  } catch (error) {
    throw new MastraError(
      {
        domain: 'SCORER',
        id: 'RUN_EXPERIMENT_TARGET_FAILED_TO_GENERATE_RESULT',
        category: 'USER',
        text: 'Failed to run experiment: Error generating result from target',
        details: {
          item: JSON.stringify(item),
        },
      },
      error,
    );
  }
}

async function executeWorkflow(target: Workflow, item: RunEvalsDataItem<any>, targetOptions?: WorkflowRunOptions) {
  const observabilityContext = resolveObservabilityContext(item);
  const run = await target.createRun({ disableScorers: true });
  const workflowResult = await run.start({
    ...targetOptions,
    ...item.startOptions,
    inputData: item.input,
    requestContext: item.requestContext,
    ...observabilityContext,
  });

  return {
    traceId: workflowResult.traceId,
    spanId: workflowResult.spanId,
    entityType: EntityType.WORKFLOW_RUN,
    scoringData: {
      input: item.input,
      output: workflowResult.status === 'success' ? workflowResult.result : undefined,
      stepResults: await loadStepResults(workflowResult.steps),
      stepExecutionPath: workflowResult.stepExecutionPath,
    },
  };
}

async function executeAgent(agent: Agent, item: RunEvalsDataItem<any>, targetOptions?: RunEvalsAgentOptions) {
  const observabilityContext = resolveObservabilityContext(item);
  const model = await agent.getModel();
  if (isSupportedLanguageModel(model)) {
    const { structuredOutput, memory, ...restOptions } = targetOptions ?? {};
    const baseOptions = {
      ...restOptions,
      ...observabilityContext,
      scorers: {},
      returnScorerData: true,
      requestContext: item.requestContext,
      // Single-turn does not own a thread, so a caller-supplied memory must carry
      // its own thread (the runEvals-level thread relaxation only applies to the
      // multi-turn `inputs`/`turns` paths, which inject a shared thread per item).
      ...(memory ? { memory: memory as AgentMemoryOption } : {}),
    };
    const result = structuredOutput
      ? await agent.generate(item.input, { ...baseOptions, structuredOutput })
      : await agent.generate(item.input, baseOptions);

    return {
      ...result,
      entityType: EntityType.AGENT,
    };
  }
  const result = await agent.generateLegacy(item.input, {
    scorers: {},
    returnScorerData: true,
    requestContext: item.requestContext,
    ...observabilityContext,
  });
  return {
    ...result,
    entityType: EntityType.AGENT,
  };
}

/** Per-turn execution record: the turn's input, its own output, and trace metadata. */
type PerTurnRecord = {
  input: AgentInputType;
  output: any;
  traceId?: string;
  spanId?: string;
  threadId?: string;
  entityType: EntityType;
};

/**
 * Runs a sequence of inputs against an agent on a single shared thread, returning
 * both the accumulated output (for holistic scoring) and each turn's individual
 * output (for per-turn assertions). Warns when the agent has no memory configured,
 * since the shared thread only recalls history when memory is present.
 */
async function runAgentTurns(
  agent: Agent,
  inputs: AgentInputType[],
  item: RunEvalsDataItem<any>,
  targetOptions?: RunEvalsAgentOptions,
): Promise<{ allOutputMessages: any[]; perTurn: PerTurnRecord[]; lastResult: any }> {
  const observabilityContext = resolveObservabilityContext(item);
  const model = await agent.getModel();
  const threadId = globalThis.crypto.randomUUID();
  const supported = isSupportedLanguageModel(model);

  // Multi-turn recall requires a configured memory store: the shared threadId is
  // what lets turn N see turns 1..N-1. Without memory each turn runs in isolation.
  const memory = await agent.getMemory({ requestContext: item.requestContext });
  if (!memory) {
    agent
      .getMastraInstance()
      ?.getLogger()
      ?.warn?.(
        `runEvals multi-turn: agent "${agent.id}" has no memory configured, so turns will not share conversation history. ` +
          `Each input runs in isolation. Configure a memory store on the agent for the agent to recall earlier turns.`,
      );
  }

  const { structuredOutput, memory: callerMemory, ...restOptions } = targetOptions ?? ({} as any);

  // Mastra memory persists and recalls messages per (resource, thread). runEvals
  // owns the thread (one per data item), so callers only supply a resource when
  // they want a specific one; otherwise we default the resource to the thread id
  // so each conversation is isolated and cross-turn recall works out of the box.
  const resourceId = callerMemory?.resource ?? threadId;
  const turnMemory = { ...callerMemory, thread: threadId, resource: resourceId };

  const allOutputMessages: any[] = [];
  const perTurn: PerTurnRecord[] = [];
  let lastResult: any = undefined;

  for (const turnInput of inputs) {
    let result: any;
    if (supported) {
      const baseOptions = {
        ...restOptions,
        ...observabilityContext,
        scorers: {},
        returnScorerData: true,
        requestContext: item.requestContext,
        memory: turnMemory,
      };
      result = structuredOutput
        ? await agent.generate(turnInput, { ...baseOptions, structuredOutput })
        : await agent.generate(turnInput, baseOptions);
    } else {
      result = await agent.generateLegacy(turnInput, {
        ...restOptions,
        scorers: {},
        returnScorerData: true,
        requestContext: item.requestContext,
        memory: turnMemory,
        ...observabilityContext,
      });
    }

    lastResult = result;

    const turnOutput = result.scoringData?.output;
    if (turnOutput) {
      allOutputMessages.push(...(Array.isArray(turnOutput) ? turnOutput : [turnOutput]));
    }
    perTurn.push({
      input: turnInput,
      output: turnOutput,
      traceId: result.traceId,
      spanId: result.spanId,
      threadId,
      entityType: EntityType.AGENT,
    });
  }

  return { allOutputMessages, perTurn, lastResult };
}

/**
 * Executes multiple turns against an agent on the same thread, accumulating
 * all output messages for scoring. Each entry in `item.inputs` is sent
 * sequentially via agent.generate() with the same threadId.
 */
async function executeAgentMultiTurn(agent: Agent, item: RunEvalsDataItem<any>, targetOptions?: RunEvalsAgentOptions) {
  const inputs: AgentInputType[] = item.inputs!;
  const { allOutputMessages, lastResult } = await runAgentTurns(agent, inputs, item, targetOptions);

  return {
    ...lastResult,
    entityType: EntityType.AGENT,
    scoringData: {
      ...lastResult?.scoringData,
      input: inputs[0], // First input as the "input" for scoring context
      output: allOutputMessages,
    },
  };
}

/**
 * Executes a conversation with per-turn assertions. Each turn is sent sequentially
 * on the same thread; the returned `perTurn` records let the caller score each turn
 * against only its own input/output.
 */
async function executeAgentTurns(agent: Agent, item: RunEvalsDataItem<any>, targetOptions?: RunEvalsAgentOptions) {
  const turns: EvalTurn[] = item.turns!;
  const inputs = turns.map(t => t.input);
  const { allOutputMessages, perTurn, lastResult } = await runAgentTurns(agent, inputs, item, targetOptions);

  return {
    ...lastResult,
    entityType: EntityType.AGENT,
    scoringData: {
      ...lastResult?.scoringData,
      input: inputs[0],
      output: allOutputMessages,
    },
    perTurn,
  };
}

const TRACE_FALLBACK = 'trajectory scorers get a flat trajectory from the run output instead';

/**
 * Attempts to extract a hierarchical trajectory from observability traces.
 * Falls back to undefined if storage is not available or trace cannot be fetched.
 * Expects the caller to have flushed observability first.
 */
async function extractTrajectoryFromTraceStore(
  mastra: any,
  traceId: string | undefined,
  spanId: string | undefined,
): Promise<ReturnType<typeof extractTrajectoryFromTrace> | undefined> {
  const storage: MastraCompositeStore | undefined = mastra?.getStorage?.();
  if (!storage || !traceId) return undefined;

  try {
    const observabilityStore = await storage.getStore('observability');
    if (!observabilityStore) return undefined;

    const trace = await observabilityStore.getTrace({ traceId });
    if (!trace?.spans?.length) {
      // Normal when no exporter writes to storage (for example, Langfuse only).
      mastra?.getLogger?.()?.debug?.(`Trace ${traceId} was not found in observability storage; ${TRACE_FALLBACK}.`);
      return undefined;
    }

    return extractTrajectoryFromTrace(trace.spans, spanId);
  } catch (error) {
    // Trace-based extraction is best-effort; fall back to existing extraction
    mastra?.getLogger?.()?.warn?.(`Failed to read trace ${traceId}; ${TRACE_FALLBACK}:`, error);
    return undefined;
  }
}

//TODO: Ideally this would run on trace data instead of targetResult data
async function runScorers(
  scorers: MastraScorer<any, any, any, any>[] | WorkflowScorerConfig | AgentScorerConfig,
  targetResult: any,
  item: RunEvalsDataItem<any>,
  mastra?: any,
): Promise<Record<string, any>> {
  const scorerResults: Record<string, any> = {};
  const targetTraceId = targetResult.traceId;
  const targetEntityType: EntityType = targetResult.entityType;

  if (Array.isArray(scorers)) {
    for (const scorer of scorers) {
      try {
        const score = await scorer.run({
          input: targetResult.scoringData?.input,
          output: targetResult.scoringData?.output,
          groundTruth: item.groundTruth,
          requestContext: item.requestContext,
          scoreSource: 'experiment',
          targetScope: 'span',
          targetEntityType,
          targetTraceId,
          targetSpanId: targetResult.spanId,
        });

        scorerResults[scorer.id] = score;
      } catch (error) {
        throw new MastraError(
          {
            domain: 'SCORER',
            id: 'RUN_EXPERIMENT_SCORER_FAILED_TO_SCORE_RESULT',
            category: 'USER',
            text: `Failed to run experiment: Error running scorer ${scorer.id}`,
            details: {
              scorerId: scorer.id,
              item: JSON.stringify(item),
            },
          },
          error,
        );
      }
    }
  } else if (targetEntityType !== EntityType.WORKFLOW_RUN && isAgentScorerConfig(scorers)) {
    // Handle agent scorer config (agent-level + trajectory scorers).
    // A trajectory-only config matches both agent and workflow shapes, so workflow targets always take the workflow path.
    if (scorers.agent) {
      const agentScorerResults: Record<string, any> = {};
      for (const scorer of scorers.agent) {
        try {
          const score = await scorer.run({
            input: targetResult.scoringData?.input,
            output: targetResult.scoringData?.output,
            groundTruth: item.groundTruth,
            requestContext: item.requestContext,
            scoreSource: 'experiment',
            targetScope: 'span',
            targetEntityType,
            targetTraceId,
            targetSpanId: targetResult.spanId,
          });
          agentScorerResults[scorer.id] = score;
        } catch (error) {
          throw new MastraError(
            {
              domain: 'SCORER',
              id: 'RUN_EXPERIMENT_SCORER_FAILED_TO_SCORE_RESULT',
              category: 'USER',
              text: `Failed to run experiment: Error running agent scorer ${scorer.id}`,
              details: {
                scorerId: scorer.id,
                item: JSON.stringify(item),
              },
            },
            error,
          );
        }
      }
      if (Object.keys(agentScorerResults).length > 0) {
        scorerResults.agent = agentScorerResults;
      }
    }

    if (scorers.trajectory) {
      const trajectoryScorerResults: Record<string, any> = {};

      // Prefer hierarchical trace-based extraction when storage + traceId are available
      const traceTrajectory = await extractTrajectoryFromTraceStore(mastra, targetResult.traceId, targetResult.spanId);

      // Fall back to flat extraction from MastraDBMessage[] tool invocations
      const rawOutput = targetResult.scoringData?.output;
      const trajectory = traceTrajectory ?? (rawOutput ? extractTrajectory(rawOutput) : { steps: [] });

      for (const scorer of scorers.trajectory) {
        try {
          const score = await scorer.run({
            input: targetResult.scoringData?.input,
            output: trajectory,
            groundTruth: item.groundTruth,
            expectedTrajectory: item.expectedTrajectory,
            requestContext: item.requestContext,
            scoreSource: 'experiment',
            targetScope: 'trajectory',
            targetEntityType,
            targetTraceId,
            targetSpanId: targetResult.spanId,
          });
          trajectoryScorerResults[scorer.id] = score;
        } catch (error) {
          throw new MastraError(
            {
              domain: 'SCORER',
              id: 'RUN_EXPERIMENT_SCORER_FAILED_TO_SCORE_TRAJECTORY',
              category: 'USER',
              text: `Failed to run experiment: Error running trajectory scorer ${scorer.id}`,
              details: {
                scorerId: scorer.id,
                item: JSON.stringify(item),
              },
            },
            error,
          );
        }
      }
      if (Object.keys(trajectoryScorerResults).length > 0) {
        scorerResults.trajectory = trajectoryScorerResults;
      }
    }
  } else {
    // Handle workflow scorer config
    const workflowScorers = scorers as WorkflowScorerConfig;
    if (workflowScorers.workflow) {
      const workflowScorerResults: Record<string, any> = {};
      for (const scorer of workflowScorers.workflow) {
        const score = await scorer.run({
          input: targetResult.scoringData.input,
          output: targetResult.scoringData.output,
          groundTruth: item.groundTruth,
          requestContext: item.requestContext,
          scoreSource: 'experiment',
          targetScope: 'span',
          targetEntityType,
          targetTraceId,
          targetSpanId: targetResult.spanId,
        });
        workflowScorerResults[scorer.id] = score;
      }
      if (Object.keys(workflowScorerResults).length > 0) {
        scorerResults.workflow = workflowScorerResults;
      }
    }

    if (workflowScorers.steps) {
      const stepScorerResults: Record<string, any> = {};
      for (const [stepId, stepScorers] of Object.entries(workflowScorers.steps)) {
        const stepResult = targetResult.scoringData.stepResults?.[stepId];
        // TODO : Ideally this would run on the trace.WORKFLOW_STEP span...
        // then we could directly add the score to that span
        if (stepResult?.status === 'success' && stepResult.output !== undefined) {
          const stepResults: Record<string, any> = {};
          for (const scorer of stepScorers) {
            try {
              const score = await scorer.run({
                input: stepResult.payload !== undefined ? stepResult.payload : targetResult.scoringData.input,
                output: stepResult.output,
                groundTruth: item.groundTruth,
                requestContext: item.requestContext,
                scoreSource: 'experiment',
                targetScope: 'span',
                targetEntityType: EntityType.WORKFLOW_STEP,
                targetTraceId,
              });
              stepResults[scorer.id] = score;
            } catch (error) {
              throw new MastraError(
                {
                  domain: 'SCORER',
                  id: 'RUN_EXPERIMENT_SCORER_FAILED_TO_SCORE_STEP_RESULT',
                  category: 'USER',
                  text: `Failed to run experiment: Error running scorer ${scorer.id} on step ${stepId}`,
                  details: {
                    scorerId: scorer.id,
                    stepId,
                  },
                },
                error,
              );
            }
          }
          if (Object.keys(stepResults).length > 0) {
            stepScorerResults[stepId] = stepResults;
          }
        }
      }
      if (Object.keys(stepScorerResults).length > 0) {
        scorerResults.steps = stepScorerResults;
      }
    }

    if (scorers.trajectory) {
      const trajectoryScorerResults: Record<string, any> = {};

      // Prefer hierarchical trace-based extraction when storage + traceId are available
      const traceTrajectory = await extractTrajectoryFromTraceStore(mastra, targetResult.traceId, targetResult.spanId);

      // Fall back to flat extraction from step results
      let trajectory = traceTrajectory;
      if (!trajectory) {
        const stepResults = targetResult.scoringData?.stepResults;
        const stepExecutionPath = targetResult.scoringData?.stepExecutionPath;
        trajectory = stepResults ? extractWorkflowTrajectory(stepResults, stepExecutionPath) : { steps: [] };
      }

      for (const scorer of scorers.trajectory) {
        try {
          const score = await scorer.run({
            input: targetResult.scoringData?.input,
            output: trajectory,
            groundTruth: item.groundTruth,
            expectedTrajectory: item.expectedTrajectory,
            requestContext: item.requestContext,
            scoreSource: 'experiment',
            targetScope: 'trajectory',
            targetEntityType: EntityType.TRAJECTORY,
            targetTraceId,
            targetSpanId: targetResult.spanId,
          });
          trajectoryScorerResults[scorer.id] = score;
        } catch (error) {
          throw new MastraError(
            {
              domain: 'SCORER',
              id: 'RUN_EXPERIMENT_SCORER_FAILED_TO_SCORE_WORKFLOW_TRAJECTORY',
              category: 'USER',
              text: `Failed to run experiment: Error running workflow trajectory scorer ${scorer.id}`,
              details: {
                scorerId: scorer.id,
                item: JSON.stringify(item),
              },
            },
            error,
          );
        }
      }
      if (Object.keys(trajectoryScorerResults).length > 0) {
        scorerResults.trajectory = trajectoryScorerResults;
      }
    }
  }

  return scorerResults;
}

/**
 * Saves scorer results to storage when running evaluations.
 * This makes scores visible in Studio's observability section.
 *
 * @deprecated Legacy scores-store path. New score emission should use `mastra.observability.addScore().
 */
async function saveScoresToStorage({
  storage,
  scorerResults,
  target,
  item,
  mastra,
}: {
  storage: any;
  scorerResults: Record<string, any>;
  target: Agent | Workflow;
  item: RunEvalsDataItem<any>;
  mastra: any;
}): Promise<void> {
  const entityId = target.id;
  const entityType = isWorkflow(target) ? 'WORKFLOW' : 'AGENT';

  const isStructuredWorkflowResult = 'workflow' in scorerResults || 'steps' in scorerResults;
  const isStructuredAgentResult = 'agent' in scorerResults || 'trajectory' in scorerResults;

  if (!isStructuredWorkflowResult && !isStructuredAgentResult) {
    // Handle flat scorer results (simple array of scorers for agents or workflows)
    for (const [scorerId, scoreResult] of Object.entries(scorerResults)) {
      if (scoreResult && typeof scoreResult === 'object' && 'score' in scoreResult) {
        await saveSingleScore({
          storage,
          scoreResult,
          scorerId,
          entityId,
          entityType,
          mastra,
          target,
          item,
        });
      }
    }
  } else if (isStructuredAgentResult) {
    // Handle agent scorer config with agent-level and trajectory scorers
    if (scorerResults.agent) {
      for (const [scorerId, scoreResult] of Object.entries(scorerResults.agent)) {
        if (scoreResult && typeof scoreResult === 'object' && 'score' in scoreResult) {
          await saveSingleScore({
            storage,
            scoreResult,
            scorerId,
            entityId,
            entityType: 'AGENT',
            mastra,
            target,
            item,
          });
        }
      }
    }

    if (scorerResults.trajectory) {
      for (const [scorerId, scoreResult] of Object.entries(scorerResults.trajectory)) {
        if (scoreResult && typeof scoreResult === 'object' && 'score' in scoreResult) {
          await saveSingleScore({
            storage,
            scoreResult,
            scorerId,
            entityId,
            entityType: 'TRAJECTORY',
            mastra,
            target,
            item,
          });
        }
      }
    }
  } else {
    // Handle workflow scorer config with workflow and step scorers
    if (scorerResults.workflow) {
      for (const [scorerId, scoreResult] of Object.entries(scorerResults.workflow)) {
        if (scoreResult && typeof scoreResult === 'object' && 'score' in scoreResult) {
          await saveSingleScore({
            storage,
            scoreResult,
            scorerId,
            entityId,
            entityType: 'WORKFLOW',
            mastra,
            target,
            item,
          });
        }
      }
    }

    if (scorerResults.steps) {
      for (const [stepId, stepScorers] of Object.entries(scorerResults.steps)) {
        for (const [scorerId, scoreResult] of Object.entries(stepScorers as Record<string, any>)) {
          if (scoreResult && typeof scoreResult === 'object' && 'score' in scoreResult) {
            await saveSingleScore({
              storage,
              scoreResult,
              scorerId,
              entityId: stepId,
              entityType: 'STEP',
              mastra,
              target,
              item,
            });
          }
        }
      }
    }
  }
}

/**
 * Saves a single scorer result to storage
 */
async function saveSingleScore({
  storage,
  scoreResult,
  scorerId,
  entityId,
  entityType,
  mastra,
  target,
  item,
  turn,
}: {
  storage: any;
  scoreResult: any;
  scorerId: string;
  entityId: string;
  entityType: string;
  mastra: any;
  target: Agent | Workflow;
  item: RunEvalsDataItem<any>;
  /** Per-turn provenance: labels the stored score with its turn index and links it to that turn's span/thread. */
  turn?: { index: number; traceId?: string; spanId?: string; threadId?: string };
}): Promise<void> {
  try {
    // A runEvals scorer may not be registered on the Mastra instance.
    let scorer: RunEvalsScorer | undefined = (Object.values(mastra?.listScorers?.() ?? {}) as RunEvalsScorer[]).find(
      entry => entry.id === scorerId,
    );

    if (!scorer) {
      // Try to get from target's scorers
      const targetScorers = await (target as any).listScorers?.();
      if (targetScorers) {
        for (const [_, scorerEntry] of Object.entries(targetScorers)) {
          if ((scorerEntry as any).scorer?.id === scorerId) {
            scorer = (scorerEntry as any).scorer;
            break;
          }
        }
      }
    }

    // Extract tracing context if available. A per-turn score links to that turn's
    // own span/thread; otherwise fall back to the item-level tracing context.
    let traceId: string | undefined;
    let spanId: string | undefined;
    if (turn?.traceId || turn?.spanId) {
      traceId = turn.traceId;
      spanId = turn.spanId;
    } else if (item.tracingContext?.currentSpan && item.tracingContext.currentSpan.isValid) {
      spanId = item.tracingContext.currentSpan.id;
      traceId = item.tracingContext.currentSpan.traceId;
    }

    // Build additional context with groundTruth if available
    const additionalContext: Record<string, any> = {};
    if (item.groundTruth !== undefined) {
      additionalContext.groundTruth = item.groundTruth;
    }

    const payload = {
      ...scoreResult,
      scorerId,
      entityId,
      entityType,
      source: 'TEST' as const,
      scorer: {
        id: scorer?.id || scorerId,
        name: scorer?.name || scorerId,
        description: scorer?.description || '',
        type: scorer?.type || 'unknown',
        ...(scorer ? { hasJudge: !!scorer.judge } : {}),
      },
      entity: {
        id: target.id,
        name: (target as any).name || target.id,
      },
      // Include requestContext from item
      requestContext: item.requestContext ? snapshotRequestContextForScore(item.requestContext) : undefined,
      // Include additionalContext with groundTruth
      additionalContext: Object.keys(additionalContext).length > 0 ? additionalContext : undefined,
      // Per-turn scores carry their turn index in metadata for UI grouping/labeling.
      // Merge onto any existing score metadata; the system-owned turnIndex is applied
      // last so it always wins over a caller-supplied `turnIndex`.
      ...(turn ? { metadata: { ...(scoreResult?.metadata ?? {}), turnIndex: turn.index } } : {}),
      ...(turn?.threadId ? { threadId: turn.threadId } : {}),
      // Include tracing information
      traceId,
      spanId,
    };

    // Legacy score-store emission. This path is being deprecated.
    await validateAndSaveScore(storage, payload);
  } catch (error) {
    // Log error but don't fail the evaluation
    mastra?.getLogger?.()?.warn?.(`Failed to save score for scorer ${scorerId}:`, error);
  }
}
