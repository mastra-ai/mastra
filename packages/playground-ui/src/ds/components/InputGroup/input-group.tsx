import { Input as InputPrimitive } from '@base-ui/react/input';
import { cva } from 'class-variance-authority';
import type { VariantProps } from 'class-variance-authority';
import * as React from 'react';

import { Button } from '@/ds/components/Button';
import { isIconButtonSize } from '@/ds/components/Button/Button';
import type { ButtonProps } from '@/ds/components/Button/Button';
import { keepOwnAccessibleName, useFieldRequired } from '@/ds/components/Field/field-control-aria';
import { controlIconState } from '@/ds/primitives/control-icon';
import { ControlSizeContext, controlHeight, controlMinHeight, controlSpacing } from '@/ds/primitives/control-size';
import type { ControlSize } from '@/ds/primitives/control-size';
import {
  deprecatedErrorAria,
  fieldErrorRimWithin,
  inputSurfaceAndFocusWithinStyle,
} from '@/ds/primitives/form-element';
import { textFieldAutofillProps } from '@/ds/primitives/password-manager-autofill';
import { TextareaControl } from '@/ds/primitives/textarea-control';
import { cn } from '@/lib/utils';

// Size flows down as `data-size` on the named group root (`group/input-group`), read by the
// control through `group-data-[size=…]` variants — no prop drilling. The one context read is
// upward: a wrapper that owns the rung (ButtonsGroup) hands it to the field.

const inputGroupBaseClassName = cn(
  // `flex-1` (not `min-w-0`) lets the root fill a flex row while keeping its content-floor
  // so it never collapses to 0. `items-center` centres the control: it carries its own
  // h-form-* (2px taller than the root's content box), so stretch would push its text low
  // / overflow the bottom border, while centring overlaps the (transparent) borders cleanly.
  'group/input-group relative flex w-full flex-1 items-center',
  // The wrapper owns its control's width — a bare control has no width of its own,
  // so the group is the one that decides the input fills the remaining space.
  '[&>[data-slot=input-group-control]]:min-w-0 [&>[data-slot=input-group-control]]:flex-1',
  'text-foreground',
  'has-[:disabled]:cursor-not-allowed has-[:disabled]:text-muted-foreground',
  // Height is on the root (border-box) so the group matches a same-size sibling control.
  // Auto height when vertical (block-* addon) or wrapping a textarea.
  'has-[>[data-align=block-start]]:h-auto has-[>[data-align=block-start]]:flex-col',
  'has-[>[data-align=block-end]]:h-auto has-[>[data-align=block-end]]:flex-col',
  'has-[textarea]:h-auto',
  'has-[>[data-align=inline-start]]:[&>[data-slot=input-group-control]]:pl-0',
  'has-[>[data-align=inline-end]]:[&>[data-slot=input-group-control]]:pr-0',
  // In flex-col, flex-1 zeroes the control's height; force flex-none + w-full instead.
  'has-[>[data-align=block-start]]:[&>[data-slot=input-group-control]]:w-full has-[>[data-align=block-start]]:[&>[data-slot=input-group-control]]:flex-none',
  'has-[>[data-align=block-end]]:[&>[data-slot=input-group-control]]:w-full has-[>[data-align=block-end]]:[&>[data-slot=input-group-control]]:flex-none',
);

const inputGroupRoundedTextareaClassName = cn(
  // Pill (rounded-full) only fits single-line inline shapes. Fall back to rounded-xl
  // whenever the group goes vertical (block-* addon) or wraps a textarea.
  'has-[>[data-align=block-start]]:rounded-xl',
  'has-[>[data-align=block-end]]:rounded-xl',
  'has-[textarea]:rounded-xl',
);

// A group wears the field material — the same `bg-card` plus rim an Input wears — so a
// group and a bare field beside it are one surface. Its states move the rim, and they
// read the nested control's focus (`focus-within`) because the wrapper never takes focus
// itself. There is no second look: a transparent `outline` group existed alongside this
// one and only ever produced two boundary languages for the same control, which is why
// four of its call sites had wrapped it in a hand-made `bg-card rounded-full` div to get
// the material back.
// eslint-disable-next-line react-refresh/only-export-components -- shared with InputNumber
export const inputGroupClassName = cn(
  inputGroupBaseClassName,
  'rounded-full',
  inputSurfaceAndFocusWithinStyle,
  fieldErrorRimWithin,
  inputGroupRoundedTextareaClassName,
);

export type InputGroupProps = React.ComponentProps<'div'> & {
  size?: ControlSize;
};

function InputGroup({ className, size, ...props }: InputGroupProps) {
  // A wrapper's rung wins over the field's own: inside a ButtonsGroup the group owns the
  // height of every segment, so a field that kept its own type scale would sit at one rung
  // and read at another.
  const groupSize = React.useContext(ControlSizeContext);
  const resolved = groupSize ?? size ?? 'md';
  return (
    <div
      role="group"
      data-slot="input-group"
      data-size={resolved}
      className={cn(
        inputGroupClassName,
        controlHeight[resolved],
        controlMinHeight[resolved],
        controlSpacing[resolved],
        controlIconState,
        'has-[:disabled]:[--control-icon:var(--control-icon-rest)]',
        className,
      )}
      {...props}
    />
  );
}

const inputGroupControlTextBySize = cn(
  'group-data-[size=sm]/input-group:text-caption',
  'group-data-[size=md]/input-group:text-body-sm',
  'group-data-[size=lg]/input-group:text-body',
);

// An addon's icon takes the group's rung, as a Button's does (`iconSizeClasses`), unless it
// sizes itself.
const inputGroupIconBySize = cn(
  "group-data-[size=sm]/input-group:[&>svg:not([class*='size-'])]:size-icon-sm",
  "group-data-[size=md]/input-group:[&>svg:not([class*='size-'])]:size-icon-md",
  "group-data-[size=lg]/input-group:[&>svg:not([class*='size-'])]:size-icon-lg",
);

const inputGroupAddonVariants = cva(
  cn(
    'flex items-center justify-center gap-2 text-muted-foreground select-none',
    inputGroupControlTextBySize,
    'group-has-[:disabled]/input-group:text-muted-foreground',
    inputGroupIconBySize,
  ),
  {
    variants: {
      variant: {
        default: '',
        flush: '',
      },
      align: {
        // Inset like a Button's icon (the group's `--control-px`, less the ink inset of a
        // 24px glyph) and spaced from the text by `--control-gap`, so a leading icon in a field
        // lines up with the icons of the pills beside it.
        // A button sits 4px from the end, as from the top and bottom, so it is concentric with the pill's end.
        'inline-start': 'order-first pr-(--control-gap) pl-[calc(var(--control-px)-2px)] has-[>button]:pl-1',
        'inline-end': 'order-last pr-[calc(var(--control-px)-2px)] pl-(--control-gap) has-[>button]:pr-1',
        'block-start': 'order-first w-full justify-start border-b border-border px-3 pt-2 pb-1',
        'block-end': 'order-last w-full justify-start border-t border-border px-3 pt-1 pb-2',
      },
    },
    compoundVariants: [
      { variant: 'flush', align: ['inline-start', 'inline-end'], className: 'gap-0 [&>button]:mx-0' },
      { variant: 'flush', align: 'inline-start', className: 'pl-0 has-[>button]:pl-0' },
      { variant: 'flush', align: 'inline-end', className: 'pr-0 has-[>button]:pr-0' },
    ],
    defaultVariants: {
      variant: 'default',
      align: 'inline-start',
    },
  },
);

export type InputGroupAddonProps = React.ComponentProps<'div'> &
  Omit<VariantProps<typeof inputGroupAddonVariants>, 'variant'> & {
    /** `flush` joins inline buttons without a gap or an inset from the field's outside edge. */
    variant?: VariantProps<typeof inputGroupAddonVariants>['variant'];
  };

function InputGroupAddon({
  className,
  align = 'inline-start',
  variant = 'default',
  onClick,
  ...props
}: InputGroupAddonProps) {
  return (
    <div
      role="group"
      data-slot="input-group-addon"
      data-align={align}
      data-variant={variant}
      className={cn(inputGroupAddonVariants({ align, variant }), className)}
      onClick={event => {
        // Click on non-interactive addon area focuses the control inside the group.
        // Skip when a button/input handled the click itself.
        const target = event.target as HTMLElement;
        if (!target.closest('button, input, textarea, [role="button"]')) {
          event.currentTarget.parentElement
            ?.querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-slot=input-group-control]')
            ?.focus();
        }
        onClick?.(event);
      }}
      {...props}
    />
  );
}

// Size flows from the parent group's `data-size` (no React context). All four sizes are
// written out so Tailwind's scanner emits them. The control is sized to the root's
// content box (token height minus the 1px border on each side) so it never overflows the
// root — otherwise, in a flex-column parent, the root's content-based minimum would win
// over its explicit height and the group would render 2px taller than a sibling control.
// The explicit height also keeps the control from collapsing to the line-height in block
// mode (flex-col + flex-none).
const inputGroupControlHeightBySize = cn(
  'group-data-[size=sm]/input-group:h-[calc(var(--spacing-control-sm)-2px)]',
  'group-data-[size=md]/input-group:h-[calc(var(--spacing-control-md)-2px)]',
  'group-data-[size=lg]/input-group:h-[calc(var(--spacing-control-lg)-2px)]',
);

// eslint-disable-next-line react-refresh/only-export-components -- shared with InputNumber
export const inputGroupControlClassName = cn(
  'min-w-0 flex-1 bg-transparent px-3 text-label zoom-safe-text text-foreground outline-hidden',
  inputGroupControlHeightBySize,
  'placeholder:text-muted-foreground placeholder:transition-opacity placeholder:duration-normal',
  'focus:placeholder:opacity-70',
  'disabled:cursor-not-allowed',
);

export type InputGroupInputProps = Omit<React.ComponentProps<'input'>, 'size'> & {
  testId?: string;
  /** @deprecated Wrap the group in `<Field invalid>`, or set `aria-invalid` on a control outside a `Field`. */
  error?: boolean;
};

function InputGroupInput({ className, testId, error, type = 'text', autoComplete, ...props }: InputGroupInputProps) {
  const fieldRequired = useFieldRequired();
  return (
    <InputPrimitive
      type={type}
      data-slot="input-group-control"
      data-testid={testId}
      className={cn(
        inputGroupControlClassName,
        // WebKit and Firefox use different selectors for native number spinners.
        '[&::-webkit-outer-spin-button]:m-0 [&::-webkit-outer-spin-button]:appearance-none',
        '[&::-webkit-inner-spin-button]:m-0 [&::-webkit-inner-spin-button]:appearance-none',
        '[&[type=number]]:[appearance:textfield]',
        // type="search": drop WebKit's native clear button so it doesn't double up with a
        // custom clear control (e.g. the scorers toolbar's InputGroupButton).
        '[&::-webkit-search-cancel-button]:appearance-none',
        className,
      )}
      {...deprecatedErrorAria(error)}
      {...fieldRequired}
      {...props}
      {...textFieldAutofillProps(autoComplete)}
      {...keepOwnAccessibleName(props)}
    />
  );
}

export type InputGroupTextareaProps = React.ComponentProps<'textarea'> & {
  testId?: string;
  /** @deprecated Wrap the group in `<Field invalid>`, or set `aria-invalid` on a control outside a `Field`. */
  error?: boolean;
};

function InputGroupTextarea({ className, testId, error, ...props }: InputGroupTextareaProps) {
  return (
    <TextareaControl
      data-slot="input-group-control"
      data-testid={testId}
      className={cn(
        'min-h-15 min-w-0 flex-1 resize-y bg-transparent px-3 py-2 zoom-safe-text text-foreground outline-hidden',
        inputGroupControlTextBySize,
        'placeholder:text-muted-foreground placeholder:transition-opacity placeholder:duration-normal',
        'focus:placeholder:opacity-70',
        'disabled:cursor-not-allowed',
        className,
      )}
      {...deprecatedErrorAria(error)}
      {...props}
    />
  );
}

export type InputGroupTextProps = React.ComponentProps<'span'>;

function InputGroupText({ className, ...props }: InputGroupTextProps) {
  return (
    <span
      className={cn(
        'flex items-center gap-2 text-caption text-muted-foreground [&_svg]:pointer-events-none',
        "[&_svg:not([class*='size-'])]:size-icon-md",
        className,
      )}
      {...props}
    />
  );
}

export type InputGroupButtonProps = Omit<React.ComponentProps<typeof Button>, 'size' | 'variant'> & {
  size?: ButtonProps['size'];
  variant?: ButtonProps['variant'];
};

// An icon button inside a field is a chip inset in it: 8px shorter than the field, so a 3px
// ring of field (plus the 1px rim) shows evenly around it, with the addon's 4px end padding
// matching that ring.
const inputGroupIconButtonBySize = cn(
  'group-data-[size=sm]/input-group:size-[calc(var(--spacing-control-sm)-8px)]',
  'group-data-[size=md]/input-group:size-[calc(var(--spacing-control-md)-8px)]',
  'group-data-[size=lg]/input-group:size-[calc(var(--spacing-control-lg)-8px)]',
);

// A labelled button is the same chip: as tall as the icon one, so a filter that grows a value when it is applied
// (an icon, then a count or a name) keeps its height, and padded tight, 6px from its sides and 4px between its
// glyph and its value.
const inputGroupTextButtonBySize = cn(
  '[--control-gap:0.25rem] [--control-px:0.375rem]',
  'group-data-[size=sm]/input-group:h-[calc(var(--spacing-control-sm)-8px)]',
  'group-data-[size=md]/input-group:h-[calc(var(--spacing-control-md)-8px)]',
  'group-data-[size=lg]/input-group:h-[calc(var(--spacing-control-lg)-8px)]',
);

function InputGroupButton({
  size = 'icon-sm',
  variant = 'ghost',
  type = 'button',
  className,
  ...props
}: InputGroupButtonProps) {
  return (
    <Button
      type={type}
      size={size}
      variant={variant}
      className={cn(isIconButtonSize(size) ? inputGroupIconButtonBySize : inputGroupTextButtonBySize, className)}
      {...props}
    />
  );
}

export { InputGroup, InputGroupAddon, InputGroupInput, InputGroupTextarea, InputGroupText, InputGroupButton };
