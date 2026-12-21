import { LoadRetryNotice } from '../load-retry-notice';
import { DEFAULT_LABEL } from './scorer-selector';
import type { ScorerFieldFrameProps } from './scorer-selector';
import { Field, FieldDescription, FieldLabel } from '@/ds/components/Field';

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
