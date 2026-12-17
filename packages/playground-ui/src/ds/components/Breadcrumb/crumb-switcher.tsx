import type { ComboboxProps } from '../Combobox';
import { IconChevronGrabberVertical } from '@/ds/icons/central/IconChevronGrabberVertical';

export const crumbSwitcherTriggerProps = {
  variant: 'ghost',
  size: 'icon-sm',
  // As tall and as square as the crumb's name: a trail has no room for a round button. 20px wide to sit
  // close to the name; `Crumb` widens its hit area.
  className: 'h-6 w-5 [--button-radius:var(--crumb-radius)]',
  icon: <IconChevronGrabberVertical className="size-icon-sm" />,
  // The trigger is just a chevron, so give the popup room for entity names.
  popupWidth: 'md',
} as const satisfies Pick<ComboboxProps, 'variant' | 'size' | 'className' | 'icon' | 'popupWidth'>;
