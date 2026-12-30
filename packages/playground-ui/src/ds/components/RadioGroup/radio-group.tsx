import { Radio as RadioPrimitive } from '@base-ui/react/radio';
import { RadioGroup as RadioGroupPrimitive } from '@base-ui/react/radio-group';
import * as React from 'react';

import { keepOwnAccessibleName, useFieldRequired } from '@/ds/components/Field/field-control-aria';
import { selectionControlStyle } from '@/ds/primitives/selection-control';
import { stackedLinesGap } from '@/ds/primitives/stack';
import { cn } from '@/lib/utils';

type RadioGroupProps = Omit<RadioGroupPrimitive.Props, 'className'> & {
  className?: string;
  /** `horizontal` lines the choices up on one row, 16px apart, and wraps them when the row runs out of room. */
  orientation?: 'vertical' | 'horizontal';
};

const orientationClassName = {
  vertical: cn('grid gap-x-2', stackedLinesGap),
  horizontal: cn('flex flex-wrap items-center gap-x-4', stackedLinesGap),
} satisfies Record<NonNullable<RadioGroupProps['orientation']>, string>;

const RadioGroup = React.forwardRef<HTMLDivElement, RadioGroupProps>(
  ({ className, orientation = 'vertical', ...props }, ref) => {
    const fieldRequired = useFieldRequired();
    return (
      <RadioGroupPrimitive
        ref={ref}
        data-slot="radio-group"
        data-orientation={orientation}
        className={cn(orientationClassName[orientation], className)}
        {...fieldRequired}
        {...props}
        {...keepOwnAccessibleName(props)}
      />
    );
  },
);
RadioGroup.displayName = 'RadioGroup';

type RadioGroupItemProps = Omit<RadioPrimitive.Root.Props, 'className'> & {
  className?: string;
};

const RadioGroupItem = React.forwardRef<HTMLSpanElement, RadioGroupItemProps>(({ className, ...props }, ref) => {
  return (
    <RadioPrimitive.Root
      ref={ref}
      data-slot="radio-group-item"
      className={cn('rounded-full', selectionControlStyle, className)}
      render={<span {...keepOwnAccessibleName(props)} />}
      {...props}
    >
      <RadioPrimitive.Indicator
        keepMounted
        className={cn(
          'flex items-center justify-center text-current',
          'scale-50 opacity-0 transition-[opacity,scale] duration-200 ease-out-custom',
          'data-[checked]:scale-100 data-[checked]:opacity-100',
          'data-[starting-style]:scale-50 data-[starting-style]:opacity-0',
          'data-[ending-style]:scale-50 data-[ending-style]:opacity-0',
        )}
      >
        <span className="size-1.5 rounded-full bg-current" />
      </RadioPrimitive.Indicator>
    </RadioPrimitive.Root>
  );
});
RadioGroupItem.displayName = 'RadioGroupItem';

export { RadioGroup, RadioGroupItem };
