import { cva } from 'class-variance-authority';
import type { VariantProps } from 'class-variance-authority';
import * as React from 'react';

import {
  deprecatedErrorAria,
  fieldErrorRim,
  fieldMonoStyle,
  fieldPlaceholderStyle,
  inlineFieldStyle,
  inputSurfaceAndFocusStyle,
  resolveFieldVariant,
  sharedFormElementDisabledStyle,
  unstyledFormElementStyle,
} from '@/ds/primitives/form-element';
import type { DeprecatedFilledVariant } from '@/ds/primitives/form-element';
import { TextareaControl } from '@/ds/primitives/textarea-control';
import { controlStateColorTransition } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

const textareaVariants = cva(
  cn(
    'flex w-full zoom-safe-text text-foreground',
    controlStateColorTransition,
    fieldPlaceholderStyle,
    fieldMonoStyle,
    // Textarea specific
    'min-h-20 resize-y',
  ),
  {
    variants: {
      variant: {
        default: cn(inputSurfaceAndFocusStyle, 'rounded-xl', sharedFormElementDisabledStyle),
        unstyled: unstyledFormElementStyle,
        // Text edited where it's shown (a description under a title): no frame at rest, a light fill on hover and
        // focus, the field's focus rim, no resize handle.
        inline: cn(inlineFieldStyle, 'resize-none'),
        // The message field of a prompt box: the box around it draws the frame and shows focus (`focus-within`),
        // so the field has neither. Body text, no resize handle. It is a composer, so its placeholder keeps the
        // muted color and focus fade composers use, not the field placeholder.
        prompt: cn(
          unstyledFormElementStyle,
          'resize-none',
          sharedFormElementDisabledStyle,
          'placeholder:text-muted-foreground placeholder:transition-opacity placeholder:duration-normal',
          'focus:placeholder:opacity-70 motion-reduce:placeholder:transition-none',
        ),
      },
      // Text here is prose that wraps, so it stays at the regular weight; single-line fields use `text-label`.
      size: {
        sm: 'px-2 py-1.5 text-caption',
        // The md Input's inset, so the text lines up with an Input stacked above or below.
        md: 'px-[.75em] py-1.5 text-body-sm',
        lg: 'px-3 py-2 text-body',
      },
      autoGrow: {
        true: 'field-sizing-content resize-none',
        false: '',
      },
      align: {
        start: 'text-start',
        center: 'text-center',
        end: 'text-end',
      },
    },
    compoundVariants: [
      { variant: 'prompt', class: 'text-body' },
      // A large prompt box is the roomy one a page opens on: 16px from its sides and top.
      { variant: 'prompt', size: 'lg', class: 'p-4' },
    ],
    defaultVariants: {
      variant: 'default',
      size: 'md',
    },
  },
);

export type TextareaProps = Omit<React.ComponentProps<'textarea'>, 'size'> &
  Omit<VariantProps<typeof textareaVariants>, 'variant'> & {
    /** `filled` is a deprecated alias for `default`; both render the filled surface. */
    variant?: VariantProps<typeof textareaVariants>['variant'] | DeprecatedFilledVariant;
    testId?: string;
    /** @deprecated Wrap the control in `<Field invalid>`, or set `aria-invalid` on a control outside a `Field`. */
    error?: boolean;
    /** Grows with its text instead of scrolling (up to a `max-h-*` from the call site), with no resize handle. */
    autoGrow?: boolean;
    /** The edge the text sits on, as on Input: `center` for a description set under a centered title. */
    align?: 'start' | 'center' | 'end';
  };

function Textarea({ className, size, testId, variant, error, autoGrow, align, ...props }: TextareaProps) {
  return (
    <TextareaControl
      className={cn(
        textareaVariants({ variant: resolveFieldVariant(variant), size, autoGrow, align }),
        fieldErrorRim,
        className,
      )}
      data-testid={testId}
      {...deprecatedErrorAria(error)}
      {...props}
    />
  );
}

export { Textarea };
