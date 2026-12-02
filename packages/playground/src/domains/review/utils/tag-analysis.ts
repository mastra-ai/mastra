import type { MastraClient } from '@mastra/client-js';
import type { ReviewItem } from '@mastra/react/hooks/review';

type ClusterFailuresParams = Parameters<MastraClient['clusterFailures']>[0];
type ClusterFailuresResult = Awaited<ReturnType<MastraClient['clusterFailures']>>;

/** Tags an LLM proposes for one review item, with its reason. */
export type TagProposal = NonNullable<ClusterFailuresResult['proposedTags']>[number];

export interface TagAnalysisRequest {
  /** The model to ask, as `provider/model`. */
  modelId: string;
  /** Instructions for the analysis; empty for none. */
  prompt: string;
}

function errorText(error: unknown): string | undefined {
  if (typeof error === 'string') return error;
  if (!error) return undefined;
  return String(error);
}

/** The request asking the model to tag these items, preferring the known tags. */
export function toClusterFailuresParams(
  items: ReviewItem[],
  tagVocabulary: string[],
  { modelId, prompt }: TagAnalysisRequest,
): ClusterFailuresParams {
  return {
    modelId,
    items: items.map(item => ({
      id: item.id,
      input: item.input,
      output: item.output ?? undefined,
      error: errorText(item.error),
      scores: item.scores,
      existingTags: item.tags.length > 0 ? item.tags : undefined,
    })),
    availableTags: tagVocabulary.length > 0 ? tagVocabulary : undefined,
    prompt: prompt || undefined,
  };
}
