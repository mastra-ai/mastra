import { Button as BaseButton } from '@base-ui/react/button';
import { cva } from 'class-variance-authority';
import type { VariantProps } from 'class-variance-authority';
import React from 'react';
import { Spinner } from '@/ds/components/Spinner/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip/tooltip';
import { IconChevronDownMedium } from '@/ds/icons/central/IconChevronDownMedium';
import { Icon } from '@/ds/icons/Icon';
import { iconSizeClasses } from '@/ds/icons/icon-size-classes';
import type { IconSize } from '@/ds/icons/icon-size-classes';
import { controlIconState } from '@/ds/primitives/control-icon';
import { controlHeight, controlSizeClasses, controlSpacing } from '@/ds/primitives/control-size';
import {
  controlFocusBorderVisible,
  raisedControlSurfaceStyle,
  sharedFormElementDisabledStyle,
} from '@/ds/primitives/form-element';
import { controlStateColorTransition, focusRing, focusRingOffset } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

import './button.css';

// Text-mode buttons are pills. Each size takes `--control-px` (the label's side padding) and
// `--control-gap` from `controlSpacing`, shared with every other pill control. The
// icon side gets 2px less, because a glyph draws inside its box: the icon then reads as far
// from the edge as the label does (shadcn's Button uses the same 2px step).
// - `[data-slot=button-icon(-end)]`: the `<Icon>` wrappers the `icon` / `iconEnd` props render.
// - `>svg`: a bare SVG passed as a leading child, before the label.
// A button with no label takes an icon-mode size instead: a fixed square with its own
// full radius, so it reads as a circle rather than a padded pill (lint rule
// `mastra/icon-button-size`).
// The radius is `--button-radius`, full by default. A button set in the corner of a rounded
// container (an attachment's action sleeve) sets it to the container's radius minus the inset
// between them, so the two corners stay concentric.
// Insets are measured from the outer edge, border included: a variant with a real border (or a
// segment a ButtonsGroup gives one) sets `--control-border` and the padding gives that width
// back, so its label sits where a borderless `default` button's does.
const TEXT_MODE_ADORNMENTS = cn(
  'rounded-(--button-radius) px-[calc(var(--control-px)-var(--control-border,0px))] [--control-icon-inset:2px]',
  'has-[>[data-slot=button-icon]]:pl-[calc(var(--control-px)-2px-var(--control-border,0px))]',
  'has-[>svg]:pl-[calc(var(--control-px)-2px-var(--control-border,0px))]',
  'has-[>[data-slot=button-icon-end]]:pr-[calc(var(--control-px)-2px-var(--control-border,0px))]',
);

const LINK_LAYOUT = cn(
  'relative size-auto gap-1 rounded-xs px-0 text-label [--control-gap:0.25rem] [--control-icon-inset:0px]',
  'before:absolute before:-inset-x-2',
  'has-[>[data-slot=button-icon-end]]:pr-0 has-[>[data-slot=button-icon]]:pl-0 has-[>svg]:pl-0',
);

const LINK_LABEL = cn(
  'relative inline-flex items-center gap-1',
  iconSizeClasses.sm,
  '[&>svg]:shrink-0',
  'after:absolute after:inset-x-0 after:bottom-0 after:h-px after:origin-left after:scale-x-0 after:bg-current',
  'after:transition-transform after:duration-fast after:ease-out-custom motion-reduce:after:transition-none',
);

// eslint-disable-next-line react-refresh/only-export-components -- exported variant helper is part of Button's public API
export const buttonVariants = cva(
  cn(
    'inline-flex cursor-pointer items-center justify-center whitespace-nowrap [--button-radius:calc(infinity*1px)]',
    controlStateColorTransition,
    '[&[aria-checked]]:transition-none [&[aria-pressed]]:transition-none',
    sharedFormElementDisabledStyle,
    'aria-disabled:pointer-events-none aria-disabled:cursor-not-allowed aria-disabled:text-muted-foreground',
    controlFocusBorderVisible,
  ),
  {
    variants: {
      variant: {
        // The raised card material, the same one a field wears: a neutral filled control is
        // one material system-wide. No border of its own — the material's rim is its edge,
        // and focus repaints that rim. Inside a ButtonsGroup the group flattens the rim and
        // hands every segment the same 1px border instead (see `buttons-group.css`).
        default: cn(
          'border-0',
          raisedControlSurfaceStyle,
          controlIconState,
          '[--control-icon-rest:var(--icon)]',
          'disabled:bg-fill-subtle aria-disabled:bg-fill-subtle',
        ),
        // Filled variants take the opaque ladder: their rest fill is a colour, not a rung
        // layered on the surface, so a state that thinned it would let whatever the button
        // covers read through the hover it is meant to answer. Their glyph colour carries the
        // meaning, so they keep it with the label instead of taking `controlIconState`.
        primary: cn(
          'border border-transparent bg-fill-inverse text-background [--control-border:1px] not-disabled:hover:bg-fill-inverse-hover not-disabled:active:bg-fill-inverse-active',
          focusRingOffset,
          'focus-visible:border-transparent',
          'disabled:bg-fill-inverse-disabled disabled:text-background/75 aria-disabled:bg-fill-inverse-disabled aria-disabled:text-background/75',
        ),
        destructive: cn(
          'border border-transparent bg-fill-destructive text-fill-destructive-foreground [--control-border:1px] not-disabled:hover:bg-fill-destructive-hover not-disabled:active:bg-fill-destructive-active',
          focusRingOffset,
          'focus-visible:border-transparent',
          'disabled:bg-fill-destructive-disabled disabled:text-fill-destructive-disabled-foreground aria-disabled:bg-fill-destructive-disabled aria-disabled:text-fill-destructive-disabled-foreground',
        ),
        'destructive-ghost': cn(
          'border border-transparent bg-transparent text-destructive-foreground [--control-border:1px] not-disabled:hover:bg-destructive-subtle not-disabled:hover:text-destructive-foreground not-disabled:active:bg-destructive-subtle-active',
          'disabled:bg-transparent disabled:text-placeholder aria-disabled:bg-transparent aria-disabled:text-placeholder',
        ),
        ghost: cn(
          'border border-transparent bg-transparent text-muted-foreground [--control-border:1px] not-disabled:hover:bg-fill-subtle not-disabled:hover:text-foreground not-disabled:active:bg-fill',
          controlIconState,
          'disabled:bg-transparent aria-disabled:bg-transparent',
        ),
        // A persistent neutral fill for selected controls. Match default's borderless
        // box so switching between the raised and subtle surfaces keeps labels in place.
        subtle: cn(
          'border-0 bg-fill-hover text-foreground not-disabled:hover:bg-fill-hover not-disabled:active:bg-fill',
          focusRing,
          'disabled:bg-transparent aria-disabled:bg-transparent',
        ),
        link: cn(
          'border-0 bg-transparent text-muted-foreground not-disabled:hover:text-foreground',
          'not-disabled:hover:[&>[data-slot=button-label]]:after:scale-x-100 not-disabled:hover:[&>[data-slot=button-label]]:after:duration-normal',
          focusRingOffset,
          'disabled:text-placeholder aria-disabled:text-placeholder',
        ),
      },
      size: {
        sm: cn(
          controlSizeClasses.sm,
          iconSizeClasses.sm,
          controlSpacing.sm,
          'gap-(--control-gap)',
          TEXT_MODE_ADORNMENTS,
        ),
        md: cn(
          controlSizeClasses.md,
          iconSizeClasses.md,
          controlSpacing.md,
          'gap-(--control-gap)',
          TEXT_MODE_ADORNMENTS,
        ),
        lg: cn(
          controlSizeClasses.lg,
          iconSizeClasses.lg,
          controlSpacing.lg,
          'gap-(--control-gap)',
          TEXT_MODE_ADORNMENTS,
        ),
        // Icon sizes: square dimensions, fully rounded → circle. Active state inherits from variant
        // so icon-mode and text-mode use the same press feedback. The glyph is sized by the `Icon`
        // wrapper the component puts around an icon-mode child, keyed off the same scale.
        'icon-sm': cn(controlHeight.sm, 'w-control-sm shrink-0 rounded-(--button-radius)'),
        'icon-md': cn(controlHeight.md, 'w-control-md shrink-0 rounded-(--button-radius)'),
        'icon-lg': cn(controlHeight.lg, 'w-control-lg shrink-0 rounded-(--button-radius)'),
      },
      // After `size`, so its classes win the merge over the rung's.
      align: {
        center: '',
        // Content from the start edge, and an `iconEnd` at the far end: a full-width row such as a
        // menu-like action, a "show more" row or a disclosure trigger.
        start: 'justify-start text-start [&>[data-slot=button-icon-end]]:ml-auto',
      },
      wrap: {
        false: '',
        // The label breaks onto more lines and the button grows to fit it, for a sentence-long label.
        true: 'h-auto py-2 whitespace-normal',
      },
      grip: {
        false: '',
        // A drag handle: the open hand at rest, the closed one while it's held.
        true: 'cursor-grab active:cursor-grabbing',
      },
      numeric: {
        false: '',
        // Figures of one width, so a count that changes doesn't move the label.
        true: 'tabular-nums',
      },
    },
    compoundVariants: [
      { variant: 'link', className: LINK_LAYOUT },
      { variant: 'link', size: ['sm', 'md', 'icon-sm', 'icon-md'], className: 'before:-inset-y-1' },
      { variant: 'link', size: ['lg', 'icon-lg'], className: 'before:-inset-y-1.5' },
    ],
    defaultVariants: {
      variant: 'default',
      size: 'md',
      align: 'center',
      wrap: false,
      grip: false,
      numeric: false,
    },
  },
);

// Public types derived from cva — single source of truth. Adding a variant or size to
// `buttonVariants` automatically updates these unions.
type ButtonVariantsProps = VariantProps<typeof buttonVariants>;
export type ButtonVariant = NonNullable<ButtonVariantsProps['variant']>;
export type ButtonSize = NonNullable<ButtonVariantsProps['size']>;
export type IconButtonSize = Extract<ButtonSize, `icon-${string}`>;
export type TextButtonSize = Exclude<ButtonSize, IconButtonSize>;

export interface ButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children'>, ButtonVariantsProps {
  render?: BaseButton.Props['render'];
  className?: string;
  /**
   * Where the content sits: `center` (default), or `start` for a full-width row (a menu-like action, a "show more"
   * row, a disclosure trigger), whose `iconEnd` then goes to the far end.
   */
  align?: ButtonVariantsProps['align'];
  /** Lets a sentence-long label break onto more lines, the button growing to fit it (a suggested prompt). */
  wrap?: boolean;
  /**
   * The button is a drag handle (a row's or a card's grip): a grab cursor, grabbing while held. Still a button, so
   * a click or a key can do the same move or open its menu.
   */
  grip?: boolean;
  /** The label holds a count that changes ("3 selected"): its figures keep one width, so the button doesn't shift. */
  numeric?: boolean;
  children: React.ReactNode;
  /** Leading icon, always rendered on the left of the label inside `<Icon>`. Ignored in icon-mode sizes. */
  icon?: React.ReactNode;
  iconEnd?: React.ReactNode;
  /**
   * The button's own action is in progress. A loader takes the place of the icon (`icon`, else `iconEnd`, else
   * the glyph of an icon-mode size); a button without an icon gets the loader on the left. The label stays.
   * Clicks do nothing while loading, and the button keeps focus, so `disabled` doesn't need to repeat it.
   */
  loading?: boolean;
  tooltip?: React.ReactNode;
  /** Side of the trigger the tooltip opens on. Defaults to `top`. */
  tooltipPosition?: 'top' | 'right' | 'bottom' | 'left';
  /** @deprecated Pass the element through `render` instead: `render={<Link href="/x" />}`. */
  as?: React.ElementType;
  /** @deprecated Set it on the element passed to `render`. */
  href?: string;
  /** @deprecated Set it on the element passed to `render`. */
  to?: string;
  /** @deprecated Set it on the element passed to `render`. */
  target?: string;
  /** @deprecated Set it on the element passed to `render`. */
  prefetch?: boolean | null;
}

// A link is not a button. `render` always entered `BaseButton`, which warns in
// development when the resolved element is not a native button. `nativeButton={false}`
// is the worse fix: Base UI then adds `role="button"` and Enter/Space handling, so a
// screen reader announces a link as a button. Render links directly instead and keep
// `BaseButton` for real buttons.
function isLinkElement(
  element: React.ReactElement,
): element is React.ReactElement<{ href?: unknown; to?: unknown; className?: string }> {
  if (element.type === 'a') return true;
  const { href, to } = element.props as { href?: unknown; to?: unknown };
  return href !== undefined || to !== undefined;
}

function preventLinkActivation(event: React.SyntheticEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

type LinkRenderProps = { href?: string; to?: string; target?: string; className?: string };

// One icon step per control step: a glyph is sized by the rung it sits in, so the
// same nominal size renders the same icon whether it arrives as an icon-mode child,
// the `icon` prop, or a bare SVG.
const iconSizeMap: Record<ButtonSize, IconSize> = {
  sm: 'sm',
  md: 'md',
  lg: 'lg',
  'icon-sm': 'sm',
  'icon-md': 'md',
  'icon-lg': 'lg',
};

function adornmentIconSize(variant: ButtonVariant, size: ButtonSize): IconSize {
  if (variant === 'link') return 'sm';
  return iconSizeMap[size];
}

/*
 * Adornments for triggers that take the Button recipe without the Button component (Select,
 * Combobox). They sit in the same slots as a Button's `icon` and `iconEnd`, so every trigger's
 * leading icon and chevron share one size and one inset from the edge.
 */

/** A trigger's leading icon. */
export function ButtonIcon({
  size,
  loading,
  children,
}: {
  size: ButtonSize;
  loading?: boolean;
  children: React.ReactNode;
}) {
  return (
    <ButtonAdornment slot="button-icon" size={iconSizeMap[size]} loading={loading}>
      {children}
    </ButtonAdornment>
  );
}

/**
 * The down chevron of a trigger that opens a list; static, it does not turn while open. Lucide's
 * chevron ink spans the middle half of its box, twice a regular icon's inset, so it pulls in by
 * 1/8em on each side to sit where a regular icon's ink would. Pass it as a Button's `iconEnd`.
 */
export function TriggerChevron() {
  return <IconChevronDownMedium aria-hidden data-slot="trigger-chevron" className="mx-[-0.125em] shrink-0" />;
}

/** The trigger chevron in a Button's end slot. */
export function ButtonChevron({ size }: { size: ButtonSize }) {
  return (
    <ButtonAdornment slot="button-icon-end" size={iconSizeMap[size]}>
      <TriggerChevron />
    </ButtonAdornment>
  );
}

function ButtonAdornment({
  slot,
  size,
  loading,
  children,
}: {
  slot: string;
  size: IconSize;
  loading?: boolean;
  children: React.ReactNode;
}) {
  if (!children && !loading) return undefined;
  return (
    <Icon data-slot={slot} data-loader-slot={loading ? loaderSlot(children) : undefined} size={size}>
      {children}
      {loading && <ButtonLoader />}
    </Icon>
  );
}

function loaderSlot(icon: React.ReactNode): 'replaced' | 'added' {
  return icon ? 'replaced' : 'added';
}

// Hidden from assistive technology, and so from the button's name: `aria-busy` on the button says it.
function ButtonLoader() {
  return <Spinner data-slot="button-loader" size="sm" role="presentation" aria-hidden />;
}

// A loading button is aria-disabled but not unavailable. It keeps its own colours, since the disabled ones are too
// faint for a label and a loader that still carry meaning, and it keeps the pointer, so its tooltip opens and a click
// lands on it instead of falling through to a clickable row behind. It just doesn't answer hover and press, so the
// recipe's classes for those states are left out; gating each one instead would change specificities that the
// recipes built on `buttonVariants` (menu rows, triggers) override.
const STATE_CLASS = /(?:hover|active|aria-disabled):/;

// eslint-disable-next-line react-refresh/only-export-components -- shared with NoticeButton
export function buttonLoadingClassName(className: string): string {
  const classes = className.split(' ').filter(name => !STATE_CLASS.test(name));
  return cn(classes, 'cursor-default');
}

function blockActivation(event: React.SyntheticEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

// Enter and Space press a button; the arrows open the menu it triggers, but still scroll the page. Every other key,
// browser and app shortcuts included, goes through. (Base UI's `focusableWhenDisabled` cancels those too.)
function blockActivationKeys(event: React.KeyboardEvent): void {
  if (event.metaKey || event.ctrlKey) return;
  if (event.key === 'Enter' || event.key === ' ') blockActivation(event);
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') event.stopPropagation();
}

// Not prevented, so a press still moves focus to the button.
function stopPropagation(event: React.SyntheticEvent): void {
  event.stopPropagation();
}

/**
 * What every loading button puts on its element, whichever element that is. The handlers capture, so neither the
 * button's own (a `render` element's included) nor a clickable parent's see the press.
 */
// eslint-disable-next-line react-refresh/only-export-components -- shared with NoticeButton
export const BUTTON_LOADING_PROPS = {
  disabled: undefined,
  'aria-busy': true,
  'aria-disabled': true,
  'data-button-loading': '',
  onClickCapture: blockActivation,
  onAuxClickCapture: blockActivation,
  onDoubleClickCapture: blockActivation,
  onPointerDownCapture: stopPropagation,
  onMouseDownCapture: stopPropagation,
  onKeyDownCapture: blockActivationKeys,
  onKeyUpCapture: blockActivationKeys,
} as const;

export function ButtonLabel({ variant, children }: { variant: ButtonVariant; children: React.ReactNode }) {
  if (variant !== 'link') return children;
  return (
    <span data-slot="button-label" className={LINK_LABEL}>
      {children}
    </span>
  );
}

// True when every child is an element (no label text). A text-sized button can still hold
// only an icon when its size is forwarded from a wrapper, and it then needs a name too.
// `<></>` fragments are expanded first: `<><svg />Save</>` has a label.
function flattenChildren(children: React.ReactNode): React.ReactNode[] {
  return React.Children.toArray(children).flatMap(child =>
    React.isValidElement<{ children?: React.ReactNode }>(child) && child.type === React.Fragment
      ? flattenChildren(child.props.children)
      : [child],
  );
}

// Text anywhere inside a child makes it a label (`<Txt>3 selected</Txt>`, `<span>Save</span>`), not a glyph.
function hasText(node: React.ReactNode): boolean {
  return React.Children.toArray(node).some(child => {
    if (typeof child === 'string' || typeof child === 'number') return String(child).trim() !== '';
    return React.isValidElement<{ children?: React.ReactNode }>(child) && hasText(child.props.children);
  });
}

function isIconOnly(children: React.ReactNode): boolean {
  const flat = flattenChildren(children);
  return flat.length > 0 && flat.every(child => React.isValidElement(child)) && !hasText(flat);
}

// Type guard: narrows `ButtonSize` to `IconButtonSize`, so an icon-mode button can be
// told from a text-mode one without a cast.
// eslint-disable-next-line react-refresh/only-export-components -- shared with Combobox's icon-only trigger
export function isIconButtonSize(size: ButtonSize | null | undefined): size is IconButtonSize {
  return size?.startsWith('icon-') ?? false;
}

export const Button = React.forwardRef<HTMLElement, ButtonProps>(
  (
    {
      className,
      render,
      as: asProp,
      href,
      to,
      target,
      prefetch,
      size,
      variant = 'default',
      align,
      wrap,
      grip,
      numeric,
      disabled,
      loading = false,
      children,
      icon,
      iconEnd,
      tooltip,
      tooltipPosition,
      'aria-label': ariaLabelProp,
      type,
      ...props
    },
    ref,
  ) => {
    const iconMode = variant !== 'link' && isIconButtonSize(size);
    const resolvedSize: ButtonSize = size ?? 'md';
    const resolvedVariant: ButtonVariant = variant ?? 'default';
    const adornmentSize = adornmentIconSize(resolvedVariant, resolvedSize);

    // Icon-only buttons need an a11y label. If a string tooltip is provided, reuse it.
    const ariaLabel =
      ariaLabelProp ?? ((iconMode || isIconOnly(children)) && typeof tooltip === 'string' ? tooltip : undefined);

    const loaderAtEnd = loading && !icon && Boolean(iconEnd);

    const content = iconMode ? (
      <Icon size={iconSizeMap[resolvedSize]} data-loader-slot={loading ? loaderSlot(children) : undefined}>
        {children}
        {loading && <ButtonLoader />}
      </Icon>
    ) : (
      <>
        <ButtonAdornment slot="button-icon" size={adornmentSize} loading={loading && !loaderAtEnd}>
          {icon}
        </ButtonAdornment>
        <ButtonLabel variant={resolvedVariant}>{children}</ButtonLabel>
        <ButtonAdornment slot="button-icon-end" size={adornmentSize} loading={loaderAtEnd}>
          {iconEnd}
        </ButtonAdornment>
      </>
    );

    const recipe = buttonVariants({ variant, size: resolvedSize, align, wrap, grip, numeric });
    const isLinkVariant = resolvedVariant === 'link';

    // The deprecated `as` API keeps its original element path rather than going through
    // Base UI. Routing it through `render` drops props Base UI does not know about — a
    // router link loses its `to` and stops navigating — and Base UI warns that a
    // non-<button> contradicts `nativeButton`.
    const LegacyComponent = render ? undefined : asProp;

    const sharedProps = {
      disabled,
      // Base UI renders `type="button"` when the prop is absent, which would quietly stop
      // a form button that relied on the native `submit` default from submitting. Passing
      // it through, `undefined` included, keeps native semantics: absent stays absent.
      // A link-styled button is never a form's submit action, so it defaults to `button`.
      type: type ?? (isLinkVariant && !LegacyComponent ? 'button' : undefined),
      'aria-label': ariaLabel,
      // Expose the variant so a parent ButtonsGroup can detect FILLED segments in CSS
      // (filled buttons have an opaque background that hides a border seam, so the group
      // paints their divider as an inset box-shadow instead — see buttons-group.css).
      'data-variant': variant,
      // Icon-mode is a square: a group that overrides the rung has to move the width with
      // the height or the circle turns into a pill (see buttons-group.css).
      'data-shape': iconMode ? 'icon' : undefined,
      className: cn(loading ? buttonLoadingClassName(recipe) : recipe, className),
      ...props,
      ...(loading ? BUTTON_LOADING_PROPS : undefined),
    };

    // Only forward what the caller actually set. Passing `href={undefined}` through to a
    // router link overwrites the href that link derives from `to`, leaving an anchor that
    // renders correctly and navigates nowhere.
    const legacyLinkProps = {
      ...(href === undefined ? null : { href }),
      ...(to === undefined ? null : { to }),
      ...(target === undefined ? null : { target }),
      ...(prefetch === undefined ? null : { prefetch }),
    };

    const linkHref = href ?? to;
    const renderedLink =
      React.isValidElement(render) && isLinkElement(render)
        ? render
        : isLinkVariant && linkHref !== undefined
          ? React.createElement<LinkRenderProps>('a', { href: linkHref, target })
          : undefined;
    const renderedLinkProps = renderedLink?.props;
    const disabledHref = renderedLink?.type !== 'a' && renderedLinkProps?.href !== undefined ? '' : undefined;
    const disabledTo = renderedLinkProps?.to !== undefined ? '' : undefined;
    const disabledLinkProps =
      disabled && !loading
        ? {
            ...(isLinkVariant ? null : { href: disabledHref }),
            ...(isLinkVariant ? null : { to: disabledTo }),
            'aria-disabled': true,
            onClick: preventLinkActivation,
            onAuxClick: preventLinkActivation,
            onKeyDown: (event: React.KeyboardEvent) => {
              if (event.key === 'Enter' || event.key === ' ') preventLinkActivation(event);
            },
          }
        : undefined;

    const button = LegacyComponent ? (
      <LegacyComponent ref={ref} {...legacyLinkProps} {...sharedProps}>
        {content}
      </LegacyComponent>
    ) : renderedLink ? (
      React.cloneElement(renderedLink as React.ReactElement<Record<string, unknown>>, {
        ref,
        ...sharedProps,
        disabled: undefined,
        type: undefined,
        ...disabledLinkProps,
        className: cn(sharedProps.className, renderedLink.props.className),
        children: content,
      })
    ) : (
      <BaseButton ref={ref} render={render} {...sharedProps}>
        {content}
      </BaseButton>
    );

    if (tooltip) {
      return (
        <Tooltip>
          <TooltipTrigger asChild>{button}</TooltipTrigger>
          <TooltipContent side={tooltipPosition}>{tooltip}</TooltipContent>
        </Tooltip>
      );
    }

    return button;
  },
);

Button.displayName = 'Button';
