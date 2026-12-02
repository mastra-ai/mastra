import { menuEmptyClass, menuPopupClass, menuSearchClasses } from '@/ds/primitives/menu-item';
import { cn } from '@/utils/cn';

/**
 * The picker wears the Combobox's look (`combobox-styles.ts`): the shared menu popup, a search row fixed on top with
 * one divider under the filters, and rows on the menu item rhythm in a list that scrolls under them.
 */
export const modelPickerStyles = {
  /**
   * Never taller than the space beside the trigger: the header and settings keep their height, and the list shrinks and
   * scrolls. Taller than a plain menu (`--spacing-dropdown`), since the list has its own cap. Where even the header
   * doesn't fit, the popup scrolls as a whole.
   */
  popup: cn(menuPopupClass, 'max-h-(--available-height) w-80 overflow-y-auto p-0'),
  /** Groups lose their own inset (the list has it) and read as sentence-case labels, like a Combobox's. */
  command: cn(
    'rounded-none bg-transparent',
    '**:[[cmdk-group-heading]]:px-[calc(var(--spacing)*2+1px)] **:[[cmdk-group]]:p-0',
    '**:[[cmdk-item]]:min-h-control-md **:[[cmdk-item]]:gap-2 **:[[cmdk-item]]:py-1 **:[[cmdk-item]]:text-menu',
  ),
  /**
   * In the popover, Command steps out of the layout so its header and list sit in the popup's column with the settings:
   * the list gives up height first, and past that the popup scrolls rather than clipping the search.
   */
  popoverCommand: 'contents',
  header: 'shrink-0 border-b border-border',
  /** Its own divider sets the search apart from the filters and notice under it. */
  searchWrapper: cn(menuSearchClasses.container, 'gap-0'),
  searchInput: cn(menuSearchClasses.input, 'rounded-none py-0'),
  /** The list scrolls like a Combobox's, with the menu's row padding. */
  listScrollArea: 'max-h-dropdown overscroll-contain [--menu-scroll-x:--spacing(1.5)] [--menu-scroll-y:--spacing(1)]',
  empty: cn(menuEmptyClass, 'm-1'),
  note: 'px-[calc(var(--spacing)*2+1px)] py-1.5',
  /** The phone sheet: touch-sized search and rows, with body-size text to match. */
  sheet: cn(
    'mx-2 w-auto rounded-2xl bg-card',
    '**:[[cmdk-input]]:h-11 **:[[cmdk-input]]:text-body',
    '**:[[cmdk-item]]:min-h-11 **:[[cmdk-item]]:gap-3 **:[[cmdk-item]]:text-body',
  ),
} as const;
