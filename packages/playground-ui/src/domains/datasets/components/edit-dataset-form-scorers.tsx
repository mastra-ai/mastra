'use client';

import { DEFAULT_SCORERS_HELPER_TEXT, DEFAULT_SCORERS_LABEL } from './default-scorers-copy';
import { useEditDatasetForm } from './edit-dataset-form-context';
import type { ScorerSelectorProps } from './experiment-trigger/scorer-selector';
import { ScorerSelector, ScorerSelectorSkeleton } from './experiment-trigger/scorer-selector';

/** The dataset's default scorers, picked among the scorers the host loaded. */
export function EditDatasetFormScorers({ scorers }: Pick<ScorerSelectorProps, 'scorers'>) {
  const { state, dispatch } = useEditDatasetForm();
  return (
    <ScorerSelector
      scorers={scorers}
      selectedScorers={state.scorerIds}
      setSelectedScorers={scorerIds => dispatch({ type: 'setScorerIds', scorerIds })}
      disabled={state.status === 'saving'}
      label={DEFAULT_SCORERS_LABEL}
      helperText={DEFAULT_SCORERS_HELPER_TEXT}
    />
  );
}

/** The default scorers field while the host loads the scorers. */
export const EditDatasetFormScorersSkeleton = () => (
  <ScorerSelectorSkeleton label={DEFAULT_SCORERS_LABEL} helperText={DEFAULT_SCORERS_HELPER_TEXT} />
);
