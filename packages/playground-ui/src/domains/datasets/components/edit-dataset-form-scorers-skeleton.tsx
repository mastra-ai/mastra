'use client';

import { DEFAULT_SCORERS_HELPER_TEXT, DEFAULT_SCORERS_LABEL } from './default-scorers-copy';
import { ScorerSelectorSkeleton } from './experiment-trigger/scorer-selector-skeleton';

/** The default scorers field while the host loads the scorers. */
export function EditDatasetFormScorersSkeleton() {
  return <ScorerSelectorSkeleton label={DEFAULT_SCORERS_LABEL} helperText={DEFAULT_SCORERS_HELPER_TEXT} />;
}
