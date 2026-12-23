import type { ClientScoreRowData } from '@mastra/client-js';
import type { ScoreRowData } from '@mastra/core/evals';
import { safeStringify } from '@mastra/core/utils/safe-stringify';
import type { SaveAsDatasetItemDialogProps } from '@/domains/datasets';
import { getShortId } from '@/ds/components/Text';

type ScoreForDatasetItem = ScoreRowData | ClientScoreRowData;

function getInitialInput(score?: ScoreForDatasetItem): string {
  if (!score) return '{}';
  // input = the full scorer.run() payload: { input, output, groundTruth }
  // groundTruth from the original experiment is not available on ScoreRowData,
  // so we omit it — user can add it manually in the editor
  return safeStringify({ input: score.input, output: score.output, groundTruth: null }, 2);
}

function getInitialGroundTruth(score?: ScoreForDatasetItem): string {
  if (!score) return '';
  // ground truth = expected scorer result — pre-fill with actual score/reason so user can adjust
  return safeStringify({ score: score.score, reason: score.reason ?? null }, 2);
}

/**
 * What a dataset item saved from a score starts from: the scorer's run as the input, its score and reason as
 * the ground truth, and the score's trace as the source. Spread it into the host's `SaveAsDatasetItemDialog`.
 */
export function scoreAsDatasetItemValues(
  score: ScoreForDatasetItem | undefined,
): Pick<SaveAsDatasetItemDialogProps, 'initialValues' | 'breadcrumb' | 'source'> {
  return {
    initialValues: { input: getInitialInput(score), groundTruth: getInitialGroundTruth(score) },
    breadcrumb: getShortId(score?.id),
    source: score?.traceId ? { type: 'trace', referenceId: score.traceId } : undefined,
  };
}
