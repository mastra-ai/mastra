import type { DatasetExperiment } from '@mastra/client-js';
import { ExperimentsList } from '@mastra/playground-ui/domains/experiments';
import { useReviewSummary } from '@mastra/react/hooks/review';

/** The Review cell of an experiment row. It reads the review summary (one shared request) and picks its state. */
export function ExperimentReviewCell({ experiment }: { experiment: DatasetExperiment }) {
  const { data, isPending, error } = useReviewSummary();

  if (isPending) return <ExperimentsList.ReviewSkeleton experiment={experiment} />;
  if (error && !data) return <ExperimentsList.ReviewError experiment={experiment} />;
  if (!data) return null;
  return <ExperimentsList.Review review={data.counts.find(counts => counts.experimentId === experiment.id)} />;
}
