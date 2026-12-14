import type { ComboboxProps } from '@/ds/components/Combobox';

/** How a dataset picker's trigger looks and where its popup opens; shared by the picker and its skeleton. */
export type PickerTriggerProps = Pick<
  ComboboxProps,
  'className' | 'container' | 'variant' | 'size' | 'popupWidth' | 'align' | 'aria-label'
>;
