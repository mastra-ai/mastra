import type { ComboboxProps } from '@/ds/components/Combobox';

/** How a workflow picker's trigger looks and where its popup opens; shared by the picker and its other states. */
export type WorkflowComboboxTriggerProps = Pick<
  ComboboxProps,
  'className' | 'variant' | 'size' | 'popupWidth' | 'align' | 'aria-label'
>;
