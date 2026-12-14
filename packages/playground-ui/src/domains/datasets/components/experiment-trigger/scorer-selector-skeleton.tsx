import { DEFAULT_LABEL } from './scorer-selector';
import type { ScorerFieldFrameProps } from './scorer-selector';
import { Combobox } from '@/ds/components/Combobox';
import { Field, FieldDescription, FieldLabel } from '@/ds/components/Field';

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
