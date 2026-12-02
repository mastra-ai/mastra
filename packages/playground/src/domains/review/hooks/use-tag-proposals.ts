import { useMastraClient } from '@mastra/react';
import type { ReviewItem } from '@mastra/react/hooks/review';
import { useState } from 'react';
import { toClusterFailuresParams } from '../utils/tag-analysis';
import type { TagAnalysisRequest, TagProposal } from '../utils/tag-analysis';

/**
 * Asks a model to propose tags for review items. Its proposals wait in `proposals` and open for review
 * (`isReviewing`); an analysis proposing nothing leaves them closed.
 */
export function useTagProposals() {
  const client = useMastraClient();
  const [proposals, setProposals] = useState<TagProposal[]>([]);
  const [isReviewing, setReviewing] = useState(false);

  const propose = async (items: ReviewItem[], tagVocabulary: string[], request: TagAnalysisRequest) => {
    const { proposedTags = [] } = await client.clusterFailures(toClusterFailuresParams(items, tagVocabulary, request));
    if (proposedTags.length === 0) return;
    setProposals(proposedTags);
    setReviewing(true);
  };

  return { proposals, isReviewing, setReviewing, propose };
}
