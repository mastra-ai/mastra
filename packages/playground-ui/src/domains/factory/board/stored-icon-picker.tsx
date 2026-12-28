import { parseIconAppearance } from '@internal/icons';
import type { IconAppearance, StoredIcon } from '@internal/icons';
import type { ReactNode } from 'react';
import {
  IconPicker,
  IconPickerColors,
  IconPickerContent,
  IconPickerGrid,
  IconPickerHeader,
  IconPickerSearch,
  IconPickerTrigger,
} from '@/ds/components/IconPicker';
import type { IconPickerTriggerProps } from '@/ds/components/IconPicker';
import type { IconSize } from '@/ds/icons/icon-size-classes';

/**
 * The picker for a board's or a phase's stored icon. A stored icon this build does not know shows `fallback`
 * until someone picks another; "Default icon" sends `null`, so the board or phase goes back to its default.
 */
export function StoredIconPicker({
  label,
  icon,
  fallback,
  defaultHue,
  size,
  variant,
  className,
  onChange,
}: {
  /** What the icon belongs to, e.g. "Planning icon". */
  label: string;
  icon: StoredIcon | null | undefined;
  /** What draws while there is no icon: the board's or the phase's default. */
  fallback: ReactNode;
  /** The hue a first pick uses, so it keeps the one the default had. */
  defaultHue?: number;
  size?: IconSize;
  variant?: IconPickerTriggerProps['variant'];
  className?: string;
  onChange: (icon: IconAppearance | null) => void;
}) {
  return (
    <IconPicker
      value={parseIconAppearance(icon)}
      onValueChange={next => onChange(next ?? null)}
      fallback={fallback}
      defaultHue={defaultHue}
    >
      <IconPickerTrigger label={label} size={size} variant={variant} className={className} />
      <IconPickerContent>
        <IconPickerHeader>
          <IconPickerSearch />
          <IconPickerColors />
        </IconPickerHeader>
        <IconPickerGrid />
      </IconPickerContent>
    </IconPicker>
  );
}
