import { menuPopupClass } from '@/ds/primitives/menu-item';
import { cn } from '@/utils/cn';

/** The picker is the Combobox parts, inline in a popover (or the phone sheet) with the provider bar and settings. */
export const modelPickerStyles = {
  /**
   * Never taller than the space beside the trigger: the header and settings keep their height, and the list shrinks and
   * scrolls. Where even the header doesn't fit, the popup scrolls as a whole (`menuPopupClass`'s overflow).
   */
  popup: cn(menuPopupClass, '@container/model-picker flex max-h-(--available-height) w-96 flex-col p-0'),
  /** Under a form field, as wide as the field: wide enough, each row shows the model's id too. */
  fieldPopup: cn(
    menuPopupClass,
    '@container/model-picker flex max-h-(--available-height) w-(--anchor-width) min-w-96 flex-col p-0',
  ),
  note: 'px-[calc(var(--spacing)*2+1px)] py-1.5',
  /** The phone sheet: touch-sized search and rows, with body-size text to match. */
  sheet: cn(
    'mx-2 flex min-h-0 flex-col overflow-hidden rounded-2xl bg-card',
    '[&_[data-slot=combobox-search]_input]:h-11 [&_[data-slot=combobox-search]_input]:text-body',
    '[&_[data-slot=combobox-item]]:min-h-11 [&_[data-slot=combobox-item]]:gap-3 [&_[data-slot=combobox-item]]:text-body',
  ),
} as const;
