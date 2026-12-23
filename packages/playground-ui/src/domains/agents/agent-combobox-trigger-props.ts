import type { ComboboxProps } from '@/ds/components/Combobox';

/** How an agent picker's trigger looks and where its popup opens; shared by the picker and its other states. */
export type AgentComboboxTriggerProps = Pick<
  ComboboxProps,
  'className' | 'variant' | 'size' | 'popupWidth' | 'align' | 'aria-label'
>;
