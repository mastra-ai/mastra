import { ErrorCategory, ErrorDomain, MastraError } from '../error';
import { extractTrajectory, saveScorePayloadSchema, wrapScalarStepResults } from '../evals';
import type { ScoringHookInput } from '../evals/types';
import { getScorerHookEntry, isScorerHookForMastra } from '../hooks/scorer-owner';
import type { Mastra } from '../mastra';
import { resolveAgentById } from '../mastra/resolve-agent';
import { EntityType, resolveExportedSpanId, resolveObservabilityContext } from '../observability';
import type { MastraStorage } from '../storage';

function toScorerTargetEntityType(entityType: string): EntityType | undefined {
  switch (entityType) {
    case 'AGENT':
      return EntityType.AGENT;
    case 'WORKFLOW':
      return EntityType.WORKFLOW_RUN;
    default:
      return undefined;
  }
}

export function createOnScorerHook(mastra: Mastra) {
  return async (hookData: ScoringHookInput) => {
    if (!isScorerHookForMastra(hookData, mastra)) {
      return;
    }

    const storage = mastra.getStorage();

    if (!storage) {
      mastra.getLogger()?.warn('Storage not found, skipping score validation and saving');
      return;
    }

    const entityId = hookData.entity.id as string;
    const entityType = hookData.entityType;
    const scorer = hookData.scorer;
    const scorerId = scorer.id as string;

    if (!scorerId) {
      mastra.getLogger()?.warn('Scorer ID not found, skipping score validation and saving');
      return;
    }

    try {
      // Prefer the scorer the run was configured with; only a hook raised
      // through the public executeHook API has to be resolved by id.
      const scorerToUse = getScorerHookEntry(hookData) ?? (await findScorer(mastra, entityId, entityType, scorerId));

      if (!scorerToUse) {
        throw new MastraError({
          id: 'MASTRA_SCORER_NOT_FOUND',
          domain: ErrorDomain.MASTRA,
          category: ErrorCategory.USER,
          text: `Scorer with ID ${scorerId} not found`,
        });
      }

      let input = hookData.input;
      let output = hookData.output;

      if (entityType === 'AGENT' && scorerToUse.scorer.type === 'trajectory' && Array.isArray(output)) {
        output = extractTrajectory(output);
      }

      const { structuredOutput, ...rest } = hookData;

      const currentSpan = resolveObservabilityContext(hookData).tracing.currentSpan;
      const traceId = currentSpan?.isValid ? currentSpan.traceId : undefined;
      // Scores are an observability signal, so they must name a span that reached
      // exporters. Durable agents run their scorers inside a workflow whose spans
      // are marked internal and never stored, so referencing the current span's raw
      // id leaves the score pointing at nothing (#23465).
      const spanId = currentSpan?.isValid ? resolveExportedSpanId(currentSpan) : undefined;
      const targetCorrelationContext = currentSpan?.isValid ? currentSpan.getCorrelationContext?.() : undefined;
      const targetMetadata = currentSpan?.isValid && currentSpan.metadata ? { ...currentSpan.metadata } : undefined;
      // A target traced with `tracingOptions.hideInput`/`hideOutput` must not have that data
      // stored again through its scores, so the flags carry over to the scorer.
      const hideInput = currentSpan?.isValid === true && currentSpan.traceState?.hideInput === true;
      const hideOutput = currentSpan?.isValid === true && currentSpan.traceState?.hideOutput === true;
      const runResult = await scorerToUse.scorer.run({
        ...rest,
        input,
        output,
        scoreSource: 'live',
        targetScope: 'span',
        targetEntityType: toScorerTargetEntityType(entityType),
        targetTraceId: traceId,
        targetSpanId: spanId,
        targetCorrelationContext,
        targetMetadata,
        ...(hideInput || hideOutput ? { _internal: { hideInput, hideOutput } } : {}),
      } as any);

      if (runResult.notScorable) {
        // The scorer declared this run has nothing to evaluate. There is no
        // score to store, and storing one would put a vacuous value into the
        // scorer's aggregates. The outcome is recorded on the scorer-run span.
        const { step, reason } = runResult.notScorable;
        mastra
          .getLogger()
          ?.debug?.(
            `Scorer ${scorerId} declared run ${runResult.runId} not scorable in step "${step}"` +
              (reason ? `: ${reason}` : ''),
          );
        return;
      }

      const payload = {
        ...rest,
        ...runResult,
        entityId,
        scorerId: scorerId,
        spanId,
        traceId,
        scorer: {
          ...rest.scorer,
          hasJudge: !!scorerToUse.scorer.judge,
        },
        metadata: {
          structuredOutput: !!structuredOutput,
        },
      };
      // Legacy score-store emission. This path is being deprecated.
      // ScoreEvent emission already happens inside MastraScorer.run() (see
      // packages/core/src/evals/base.ts). The hook must not republish or every
      // exporter would receive the same score twice.
      await validateAndSaveScore(storage, redactScorePayload(payload, { hideInput, hideOutput }));
    } catch (error) {
      const mastraError = new MastraError(
        {
          id: 'MASTRA_SCORER_FAILED_TO_RUN_HOOK',
          domain: ErrorDomain.SCORER,
          category: ErrorCategory.USER,
          details: {
            scorerId,
            entityId,
            entityType,
          },
        },
        error,
      );

      const logger = mastra.getLogger();
      logger?.trackException(mastraError);
      logger?.error(
        `Scorer '${scorerId}' failed to score ${entityType} '${entityId}'; the live score was not saved: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
}

/** Stored in place of hidden values; `input` and `output` are non-nullable score columns. */
export const REDACTED_SCORE_VALUE = '[REDACTED]';

/**
 * Score fields derived from the scored data. Step results and prompts are built from the
 * input and output together, and a judge's reason routinely quotes them, so these are hidden
 * when either side is.
 */
const DERIVED_SCORE_FIELDS = [
  'preprocessStepResult',
  'extractStepResult',
  'analyzeStepResult',
  'preprocessPrompt',
  'extractPrompt',
  'analyzePrompt',
  'generateScorePrompt',
  'generateReasonPrompt',
  'reasonPrompt',
  'reason',
] as const;

export function redactScorePayload<T extends Record<string, any>>(
  payload: T,
  { hideInput, hideOutput }: { hideInput: boolean; hideOutput: boolean },
): T {
  if (!hideInput && !hideOutput) {
    return payload;
  }

  const redacted: Record<string, any> = {
    ...payload,
    input: REDACTED_SCORE_VALUE,
    output: REDACTED_SCORE_VALUE,
  };
  for (const field of DERIVED_SCORE_FIELDS) {
    if (redacted[field] !== undefined) {
      redacted[field] = typeof redacted[field] === 'string' ? REDACTED_SCORE_VALUE : undefined;
    }
  }
  return redacted as T;
}

/**
 * @deprecated Legacy scores-store path. New score emission should use `mastra.observability.addScore()`.
 */
export async function validateAndSaveScore(storage: MastraStorage, payload: unknown) {
  const scoresStore = await storage.getStore('scores');
  if (!scoresStore) {
    throw new MastraError({
      id: 'MASTRA_SCORES_STORAGE_NOT_AVAILABLE',
      domain: ErrorDomain.STORAGE,
      category: ErrorCategory.SYSTEM,
      text: 'Scores storage domain is not available',
    });
  }
  const parsed = saveScorePayloadSchema.safeParse(wrapScalarStepResults(payload));
  if (!parsed.success) {
    const scorerId = (payload as { scorerId?: unknown } | null)?.scorerId;
    throw new MastraError(
      {
        id: 'MASTRA_SCORE_PAYLOAD_INVALID',
        domain: ErrorDomain.SCORER,
        category: ErrorCategory.USER,
        text: `Invalid score payload for scorer '${String(scorerId)}': ${parsed.error.message}`,
        details: { scorerId: String(scorerId) },
      },
      parsed.error,
    );
  }
  const payloadToSave = parsed.data;
  await scoresStore.saveScore(payloadToSave);
}

async function findScorer(mastra: Mastra, entityId: string, entityType: string, scorerId: string) {
  let scorerToUse;
  if (entityType === 'AGENT') {
    try {
      // Registry first, then stored agents via the editor.
      const resolved = await resolveAgentById(mastra, entityId);
      if (resolved.status === 'found') {
        const scorers = await resolved.agent.listScorers();
        for (const [_, scorer] of Object.entries(scorers)) {
          if (scorer.scorer.id === scorerId) {
            scorerToUse = scorer;
            break;
          }
        }
      }
    } catch {
      // Resolution or scorer listing failed — fall back to mastra-registered scorer
    }
  } else if (entityType === 'WORKFLOW') {
    let workflow: ReturnType<Mastra['getWorkflowById']> | undefined;
    try {
      workflow = mastra.getWorkflowById(entityId);
    } catch {
      // Nested workflows aren't registered on Mastra — fall back to mastra-registered scorer
    }
    if (workflow) {
      const scorers = await workflow.listScorers();
      for (const [_, scorer] of Object.entries(scorers)) {
        if (scorer.scorer.id === scorerId) {
          scorerToUse = scorer;
          break;
        }
      }
    }
  }

  // Fallback to mastra-registered scorer
  if (!scorerToUse) {
    const mastraRegisteredScorer = mastra.getScorerById(scorerId);
    scorerToUse = mastraRegisteredScorer ? { scorer: mastraRegisteredScorer } : undefined;
  }

  return scorerToUse;
}
