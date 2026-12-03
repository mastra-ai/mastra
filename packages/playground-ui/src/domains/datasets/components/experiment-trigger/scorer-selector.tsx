import type { GetScorersResponse } from '@mastra/client-js';
import type { ReactNode, RefObject } from 'react';
import { LoadRetryNotice } from '../load-retry-notice';
import { Combobox } from '@/ds/components/Combobox';
import { Field, FieldDescription, FieldLabel } from '@/ds/components/Field';

interface ScorerFieldFrameProps {
  label?: ReactNode;
  helperText?: string;
}

export interface ScorerSelectorProps extends ScorerFieldFrameProps {
  /** The scorers the host loaded; only the registered ones are offered. */
  scorers: GetScorersResponse;
  selectedScorers: string[];
  setSelectedScorers: (scorers: string[]) => void;
  disabled?: boolean;
  container?: RefObject<HTMLElement | null>;
}

const DEFAULT_LABEL = 'Scorers (Optional)';

/** Picks scorers among the ones the host loaded. */
export function ScorerSelector({
  scorers,
  selectedScorers,
  setSelectedScorers,
  disabled = false,
  container,
  label = DEFAULT_LABEL,
  helperText,
}: ScorerSelectorProps) {
  const options = Object.entries(scorers)
    .filter(([, scorer]) => scorer.isRegistered)
    .map(([id, scorer]) => ({
      value: id,
      label: scorer.scorer?.config?.name || id,
      description: scorer.scorer?.config?.description || '',
    }));

  return (
    <Field>
      <FieldLabel>{label}</FieldLabel>
      <Combobox
        multiple
        options={options}
        value={selectedScorers}
        onValueChange={setSelectedScorers}
        placeholder="Select scorers"
        searchPlaceholder="Search scorers"
        emptyText="No scorers available"
        disabled={disabled}
        container={container}
      />
      {helperText && <FieldDescription>{helperText}</FieldDescription>}
    </Field>
  );
}

/** The scorers field while the host loads the scorers: same label and help, a disabled picker. */
export function ScorerSelectorSkeleton({ label = DEFAULT_LABEL, helperText }: ScorerFieldFrameProps) {
  return (
    <Field>
      <FieldLabel>{label}</FieldLabel>
      <Combobox multiple options={[]} value={[]} placeholder="Loading scorers..." disabled />
      {helperText && <FieldDescription>{helperText}</FieldDescription>}
    </Field>
  );
}

export interface ScorerSelectorErrorProps extends ScorerFieldFrameProps {
  /** Loads the scorers again (e.g. the scorers query's `refetch`). */
  onRetry: () => void;
}

/** The scorers field when the host could not load the scorers: same label and help, why, and a way to try again. */
export function ScorerSelectorError({ label = DEFAULT_LABEL, helperText, onRetry }: ScorerSelectorErrorProps) {
  return (
    <Field>
      <FieldLabel>{label}</FieldLabel>
      <LoadRetryNotice message="Could not load the scorers." onRetry={onRetry} />
      {helperText && <FieldDescription>{helperText}</FieldDescription>}
    </Field>
  );
}
