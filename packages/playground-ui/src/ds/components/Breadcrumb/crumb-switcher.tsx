import type { ComboboxProps } from '../Combobox';
import { IconChevronGrabberVertical } from '@/ds/icons/central/IconChevronGrabberVertical';

export const crumbSwitcherTriggerProps = {
  variant: 'ghost',
  size: 'icon-sm',
  icon: <IconChevronGrabberVertical className="size-icon-md" />,
  // The trigger is just a chevron, so give the popup room for entity names.
  popupWidth: 'md',
} as const satisfies Pick<ComboboxProps, 'variant' | 'size' | 'icon' | 'popupWidth'>;
