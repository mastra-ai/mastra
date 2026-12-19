import { Checkbox as CheckboxPrimitive } from '@base-ui/react/checkbox';
import * as React from 'react';

import { keepOwnAccessibleName, useFieldRequired } from '@/ds/components/Field/field-control-aria';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconMinusMedium } from '@/ds/icons/central/IconMinusMedium';
import { selectionControlStyle } from '@/ds/primitives/selection-control';
import { cn } from '@/lib/utils';

/**
 * Radix-style tri-state value for the controlled `checked` prop. Base UI splits
 * this into a strict `checked` boolean plus a separate `indeterminate` boolean —
 * we keep the Radix union here so existing consumers (which pass
 * `checked="indeterminate"`) keep working without changes.
 *
 * `defaultChecked` is intentionally a plain boolean: an uncontrolled checkbox
 * cannot start "indeterminate" and then be toggled out of it (the indeterminate
 * state is inherently controlled), so `'indeterminate'` is not allowed there.
 */
export type CheckedState = boolean | 'indeterminate';

type CheckboxProps = Omit<CheckboxPrimitive.Root.Props, 'className' | 'checked'> & {
  className?: string;
  checked?: CheckedState;
  /** `sm` is a 14px box for dense lists (a filter's choices) beside 12px text; `md` is the 16px default. */
  size?: 'sm' | 'md';
};

const Checkbox = React.forwardRef<HTMLSpanElement, CheckboxProps>(
  ({ className, checked, indeterminate, size = 'md', ...props }, ref) => {
    // Translate the Radix `'indeterminate'` sentinel into Base UI's dedicated
    // `indeterminate` prop while leaving `checked` as a boolean.
    const isCheckedIndeterminate = checked === 'indeterminate';
    const fieldRequired = useFieldRequired();

    return (
      <CheckboxPrimitive.Root
        ref={ref}
        checked={isCheckedIndeterminate ? false : checked}
        indeterminate={indeterminate ?? isCheckedIndeterminate}
        data-slot="checkbox"
        data-size={size}
        render={<span {...keepOwnAccessibleName(props)} />}
        className={cn(
          'peer rounded-[0.3125rem]',
          selectionControlStyle,
          size === 'sm' && 'size-3.5',
          // Indeterminate is checkbox-only and mirrors the checked chip.
          'data-[indeterminate]:border-foreground data-[indeterminate]:bg-foreground data-[indeterminate]:text-background',
          'data-[indeterminate]:hover:border-foreground/90 data-[indeterminate]:hover:bg-foreground/90',
          'data-[indeterminate]:active:border-foreground/75 data-[indeterminate]:active:bg-foreground/75',
          'data-[disabled]:data-[indeterminate]:border-muted-foreground data-[disabled]:data-[indeterminate]:bg-muted-foreground data-[disabled]:data-[indeterminate]:text-background',
          className,
        )}
        {...fieldRequired}
        {...props}
      >
        <CheckboxPrimitive.Indicator
          keepMounted
          className={cn(
            'group/checkbox-indicator flex items-center justify-center text-current',
            'scale-75 opacity-0 transition-[opacity,transform] duration-200 ease-out-custom',
            'data-[checked]:scale-100 data-[checked]:opacity-100',
            'data-[indeterminate]:scale-100 data-[indeterminate]:opacity-100',
            'data-[starting-style]:scale-75 data-[starting-style]:opacity-0',
            'data-[ending-style]:scale-75 data-[ending-style]:opacity-0',
          )}
        >
          <CheckboxIndicatorIcon size={size} />
        </CheckboxPrimitive.Indicator>
      </CheckboxPrimitive.Root>
    );
  },
);
Checkbox.displayName = 'Checkbox';

/**
 * Picks the checkmark vs. the dash based on the Indicator's data attributes.
 * The Indicator stays mounted so unchecked transitions can animate out cleanly.
 */
function CheckboxIndicatorIcon({ size }: { size: NonNullable<CheckboxProps['size']> }) {
  const glyphSize = size === 'sm' ? 'size-2.5' : 'size-icon-xs';
  return (
    <>
      <IconCheckmark2Medium
        className={cn(
          'stroke-3.25 scale-95 transition-[stroke-dashoffset,transform] duration-200 ease-out-custom',
          glyphSize,
          // Lucide's check path is ~22.6 units long. Use a longer dash so the
          // final checked mark is never clipped.
          '[stroke-dasharray:28] [stroke-dashoffset:28]',
          'group-data-[checked]/checkbox-indicator:[stroke-dashoffset:0]',
          'group-data-[checked]/checkbox-indicator:scale-100',
          'group-data-[indeterminate]/checkbox-indicator:hidden',
        )}
      />
      <IconMinusMedium
        className={cn(
          'stroke-3.25 hidden scale-95 transition-transform duration-200 ease-out-custom',
          glyphSize,
          'group-data-[indeterminate]/checkbox-indicator:block',
          'group-data-[indeterminate]/checkbox-indicator:scale-100',
        )}
      />
    </>
  );
}

export { Checkbox };
export type { CheckboxProps };
