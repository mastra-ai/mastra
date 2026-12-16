import { Combobox } from '@/ds/components/Combobox';
import type { ComboboxPickerProps } from '@/ds/components/Combobox';

/** The workflow picker while the host loads the workflows. */
export function WorkflowComboboxSkeleton(trigger: ComboboxPickerProps) {
  return <Combobox {...trigger} options={[]} placeholder="Loading workflows..." disabled />;
}
