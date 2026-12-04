'use client';

import { DEFAULT_SCORERS_HELPER_TEXT, DEFAULT_SCORERS_LABEL } from './default-scorers-copy';
import type { ScorerSelectorErrorProps } from './experiment-trigger/scorer-selector-error';
import { ScorerSelectorError } from './experiment-trigger/scorer-selector-error';

/** The default scorers field when the host could not load the scorers. */
export function EditDatasetFormScorersError({ onRetry }: Pick<ScorerSelectorErrorProps, 'onRetry'>) {
  return (
    <ScorerSelectorError label={DEFAULT_SCORERS_LABEL} helperText={DEFAULT_SCORERS_HELPER_TEXT} onRetry={onRetry} />
  );
}
