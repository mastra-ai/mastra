import { Input as InputPrimitive } from '@base-ui/react/input';
import { cva } from 'class-variance-authority';
import type { VariantProps } from 'class-variance-authority';
import * as React from 'react';

import { keepOwnAccessibleName, useFieldRequired } from '@/ds/components/Field/field-control-aria';
import { controlSizeClasses } from '@/ds/primitives/control-size';
import {
  deprecatedErrorAria,
  fieldErrorRim,
  inlineFieldStyle,
  inputSurfaceAndFocusStyle,
  resolveFieldVariant,
  sharedFormElementDisabledStyle,
  unstyledFormElementStyle,
} from '@/ds/primitives/form-element';
import type { DeprecatedFilledVariant } from '@/ds/primitives/form-element';
import { textFieldAutofillProps } from '@/ds/primitives/password-manager-autofill';
import { textStyle } from '@/ds/primitives/text';
import { controlStateColorTransition } from '@/ds/primitives/transitions';
import type { TextRole } from '@/ds/tokens';
import { cn } from '@/lib/utils';

const inputVariants = cva(
  cn(
    // A text field is a block control: it fills its field. Content-sized controls (a
    // Select or Combobox trigger, a Button) do the opposite and let the call site grow them.
    'flex w-full zoom-safe-text text-ellipsis text-foreground',
    controlStateColorTransition,
    'placeholder:text-muted-foreground placeholder:transition-opacity placeholder:duration-normal',
    'focus:placeholder:opacity-70 motion-reduce:placeholder:transition-none',
    // Native number spinners clip the pill; WebKit and Firefox need different selectors.
    '[&::-webkit-outer-spin-button]:m-0 [&::-webkit-outer-spin-button]:appearance-none',
    '[&::-webkit-inner-spin-button]:m-0 [&::-webkit-inner-spin-button]:appearance-none',
    '[&[type=number]]:[appearance:textfield]',
    // type="search": drop WebKit's native clear button so the DS owns the search chrome.
    // Compose an <InputGroup> with an InputGroupButton to add a clear control.
    '[&::-webkit-search-cancel-button]:appearance-none',
    // type="time": swap the browser's picker icon (Chromium only, and it opens Chromium's
    // picker) for the DS clock, drawn as a background so it shows in every browser.
    '[&::-webkit-calendar-picker-indicator]:hidden',
    '[&[type=time]]:bg-(image:--time-field-icon) [&[type=time]]:bg-size-[0.875rem] [&[type=time]]:bg-no-repeat',
    '[&[type=time]]:bg-position-[right_0.5rem_center] [&[type=time]]:pr-6',
  ),
  {
    variants: {
      variant: {
        default: cn(inputSurfaceAndFocusStyle, 'rounded-full', sharedFormElementDisabledStyle),
        // Bare text in a box that draws the frame, the spacing and the focus (a composer card, a chip being
        // renamed): no fill, rim, height or padding of its own.
        unstyled: unstyledFormElementStyle,
        // A value edited where it's shown (a title, a name): it reads as the text until hovered or focused, then
        // takes a light fill, and focus repaints the field rim.
        inline: inlineFieldStyle,
      },
      size: {
        sm: cn(controlSizeClasses.sm, 'px-[.75em]'),
        md: cn(controlSizeClasses.md, 'px-[.75em]'),
        lg: cn(controlSizeClasses.lg, 'px-[.85em]'),
      },
    },
    compoundVariants: [{ variant: 'unstyled', class: 'h-auto px-0' }],
    defaultVariants: {
      variant: 'default',
      size: 'md',
    },
  },
);

export type InputProps = Omit<React.ComponentProps<'input'>, 'size'> &
  Omit<VariantProps<typeof inputVariants>, 'variant'> & {
    /** `filled` is a deprecated alias for `default`; both render the filled surface. */
    variant?: VariantProps<typeof inputVariants>['variant'] | DeprecatedFilledVariant;
    testId?: string;
    /** @deprecated Wrap the control in `<Field invalid>`, or set `aria-invalid` on a control outside a `Field`. */
    error?: boolean;
    /**
     * Leave unset (or `"off"`) for app data: the field renders `autocomplete="off"` plus the
     * ignore attributes of the common password managers, so a "Name" field doesn't get an
     * identity popup. Pass a real autofill token (`email`, `username`, `current-password`,
     * `new-password`, `one-time-code`, ...) on credential and account forms to opt back in.
     */
    autoComplete?: React.HTMLInputAutoCompleteAttribute;
    /** `mono` for a code-like value: an id, a key, a token, a path. */
    font?: 'body' | 'mono';
    /** Where the value sits: `end` for a figure in a column, `center` for a name under a centred heading. */
    align?: 'start' | 'center' | 'end';
    /**
     * The type role of the value, when the field edits text that is shown in that role (a card title, a page
     * heading). Defaults to the role of the field's `size`.
     */
    textVariant?: TextRole;
  };

/**
 * Single-line text field. Opts out of password manager autofill unless `autoComplete`
 * names a real autofill token; see `textFieldAutofillProps`.
 */
function Input({
  className,
  size,
  testId,
  variant,
  error,
  autoComplete,
  font,
  align,
  textVariant,
  ...props
}: InputProps) {
  const fieldRequired = useFieldRequired();
  return (
    <InputPrimitive
      className={cn(
        inputVariants({ variant: resolveFieldVariant(variant), size }),
        textStyle({ variant: textVariant, font: font === 'mono' ? 'mono' : undefined, align }),
        fieldErrorRim,
        className,
      )}
      data-testid={testId}
      {...deprecatedErrorAria(error)}
      {...fieldRequired}
      {...props}
      {...textFieldAutofillProps(autoComplete)}
      {...keepOwnAccessibleName(props)}
    />
  );
}

export { Input };
