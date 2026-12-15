import { cva } from 'class-variance-authority';
import type { VariantProps } from 'class-variance-authority';
import * as React from 'react';
import { surfaceRimFocus } from '@/ds/primitives/form-element';
import { illustrationPlateStyle } from '@/ds/primitives/illustration-plate';
import { fieldsOnNested, raisedSurfaceStyle, surfaceStateLayerStyle } from '@/ds/primitives/raised-surface';
import { blocksGap, titleGap } from '@/ds/primitives/stack';
import { textStyle } from '@/ds/primitives/text';
import { focusRingInset } from '@/ds/primitives/transitions';
import type { LinkComponent } from '@/ds/types/link-component';
import { cn } from '@/lib/utils';

const emphasisOnHover = cn(
  'motion-safe:not-disabled:not-aria-disabled:hover:[&_[data-emphasis=grow-y]]:scale-y-125',
  'motion-safe:not-disabled:not-aria-disabled:hover:[&_[data-emphasis=grow-x]]:scale-x-125',
  'motion-safe:not-disabled:not-aria-disabled:hover:[&_[data-emphasis=pop]]:scale-110',
  'motion-safe:not-disabled:not-aria-disabled:focus-visible:[&_[data-emphasis=grow-y]]:scale-y-125',
  'motion-safe:not-disabled:not-aria-disabled:focus-visible:[&_[data-emphasis=grow-x]]:scale-x-125',
  'motion-safe:not-disabled:not-aria-disabled:focus-visible:[&_[data-emphasis=pop]]:scale-110',
);

// `text-body-sm` is the card's base role: text placed straight in a card (a count, a diff stat, a trigger
// label) reads as dense body instead of falling back to the browser's 16px. Parts that carry a role of their
// own (CardTitle, Txt, controls) keep it.
const cardVariants = cva(
  cn(
    raisedSurfaceStyle,
    'rounded-xl text-body-sm transition-all duration-normal ease-out-custom motion-reduce:transition-none',
    // A `CardLegend` is placed on the card's top edge.
    'has-[>[data-slot=card-legend]]:relative',
  ),
  {
    variants: {
      elevation: {
        flat: 'shadow-none',
        raised: '',
      },
      interactive: {
        true: cn(
          surfaceStateLayerStyle,
          surfaceRimFocus,
          emphasisOnHover,
          'cursor-pointer active:scale-99 aria-[current=true]:[--surface-rim:var(--border-focus)]',
        ),
        false: '',
      },
      clip: {
        true: 'overflow-hidden',
        false: '',
      },
      fill: {
        // The content takes the height the header leaves and scrolls; anything else in the card sizes itself.
        true: 'flex flex-col [&>[data-slot=card-content]]:min-h-0 [&>[data-slot=card-content]]:flex-1 [&>[data-slot=card-content]]:overflow-y-auto',
        false: '',
      },
    },
    compoundVariants: [
      {
        elevation: 'flat',
        interactive: true,
        class: cn(
          focusRingInset,
          'aria-[current=true]:outline-1 aria-[current=true]:-outline-offset-1 aria-[current=true]:outline-border-focus aria-[current=true]:outline-solid',
        ),
      },
    ],
    defaultVariants: {
      elevation: 'raised',
      interactive: false,
      clip: false,
      fill: false,
    },
  },
);

type CardLayoutProps = {
  /** Clips what it holds to the card's corners and height: content that runs to its edges (a table, a tree, a
   * header bar), a drawing set in a corner, or a body taller than the card. */
  clip?: boolean;
  /** For a card given a fixed height (a grid cell, a panel): its parts stack in a column and its `CardContent`
   * takes the height left under the header and scrolls. */
  fill?: boolean;
};

export type CardProps = React.HTMLAttributes<HTMLDivElement> &
  Omit<VariantProps<typeof cardVariants>, keyof CardLayoutProps> &
  CardLayoutProps & {
    as?: React.ElementType;
  };

export const Card = React.forwardRef<HTMLDivElement, CardProps>(
  ({ className, elevation, interactive, clip, fill, as, ...props }, ref) => {
    const Component = as || (interactive ? 'button' : 'div');

    return (
      <Component
        ref={ref}
        type={Component === 'button' ? 'button' : undefined}
        className={cn(cardVariants({ elevation, interactive, clip, fill }), className)}
        {...props}
      />
    );
  },
);
Card.displayName = 'Card';

export type CardLinkProps = Omit<React.ComponentPropsWithoutRef<'a'>, 'href'> &
  Pick<VariantProps<typeof cardVariants>, 'elevation'> & {
    href: string;
    LinkComponent?: LinkComponent;
    /** Covers the nearest positioned ancestor marked `group/card` as the card's hit area, with the card's content
     * laid over it (`pointer-events-none`). The card keeps its hover and focus wash while a control in that content
     * (a hover card trigger, a tooltip) is hovered or focused. */
    stretched?: boolean;
  };

export function CardLink({ className, elevation, stretched, LinkComponent: Link = 'a', ...props }: CardLinkProps) {
  return (
    <Link
      className={cn(
        cardVariants({ elevation, interactive: true }),
        stretched &&
          'absolute inset-0 group-focus-within/card:bg-[linear-gradient(var(--fill-subtle),var(--fill-subtle))] group-hover/card:bg-[linear-gradient(var(--fill-subtle),var(--fill-subtle))]',
        className,
      )}
      {...props}
    />
  );
}

// Card Header component
// `stacked` (default): title over description, no bottom padding. The CardContent below brings its own 12px,
// so the title sits 12px from the top, the sides and the content alike. A `CardAction` takes a second column
// beside the title.
// `bar`: one row (a title beside tabs or a status) closed by a hairline, like a toolbar on top of the card.
const cardHeaderVariants = cva('px-3', {
  variants: {
    variant: {
      // A flex column, so a header an app lays out as a row (`flex-row`) still does. With a `CardAction` it becomes
      // a grid: the title and description in the first column, the action at the end of the title's line.
      stacked: [
        'flex flex-col pt-3',
        'has-[>[data-slot=card-action]]:grid has-[>[data-slot=card-action]]:auto-rows-min has-[>[data-slot=card-action]]:grid-cols-[minmax(0,1fr)_auto] has-[>[data-slot=card-action]]:gap-x-3',
        titleGap,
      ],
      bar: 'flex items-center gap-3 border-b border-border py-1',
    },
  },
  defaultVariants: {
    variant: 'stacked',
  },
});

export type CardHeaderProps = React.HTMLAttributes<HTMLDivElement> & VariantProps<typeof cardHeaderVariants>;

export const CardHeader = React.forwardRef<HTMLDivElement, CardHeaderProps>(({ className, variant, ...props }, ref) => (
  <div ref={ref} data-slot="card-header" className={cn(cardHeaderVariants({ variant }), className)} {...props} />
));
CardHeader.displayName = 'CardHeader';

// Card Action component
// Controls or a reading that belong to the title (a "View all" link, a picker, a diff stat), at the end of
// the title's line. It pulls in 4px above and below so a 28px control (`size="sm"`, `icon-sm`) shares the
// title's 20px line instead of pushing the title down.
export type CardActionProps = React.HTMLAttributes<HTMLDivElement>;

export const CardAction = React.forwardRef<HTMLDivElement, CardActionProps>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    data-slot="card-action"
    className={cn('col-start-2 row-start-1 -my-1 flex items-center gap-1 justify-self-end', className)}
    {...props}
  />
));
CardAction.displayName = 'CardAction';

// Card Media component
// A full-bleed band (an image, a gradient fill) at the top or bottom of the card. It takes the card's
// corners and positions what it holds, so a `GradientFill` or an image fills it. The caller sets its height.
export type CardMediaProps = React.HTMLAttributes<HTMLDivElement>;

export const CardMedia = React.forwardRef<HTMLDivElement, CardMediaProps>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    data-slot="card-media"
    className={cn('relative overflow-hidden first:rounded-t-[inherit] last:rounded-b-[inherit]', className)}
    {...props}
  />
));
CardMedia.displayName = 'CardMedia';

// Card Title component
export type CardTitleProps = React.HTMLAttributes<HTMLHeadingElement> & {
  /** Keeps the title on one line, cut with an ellipsis (a tile in a dense grid). Pass the full text as `title`. */
  truncate?: boolean;
};

export const CardTitle = React.forwardRef<HTMLHeadingElement, CardTitleProps>(
  ({ className, truncate, ...props }, ref) => (
    <h3 ref={ref} className={cn('text-subheading text-foreground', truncate && 'truncate', className)} {...props} />
  ),
);
CardTitle.displayName = 'CardTitle';

// Card Description component
export type CardDescriptionProps = React.HTMLAttributes<HTMLParagraphElement> & {
  /** Keeps the description on one line, cut with an ellipsis. Pass the full text as `title`. */
  truncate?: boolean;
};

export const CardDescription = React.forwardRef<HTMLParagraphElement, CardDescriptionProps>(
  ({ className, truncate, ...props }, ref) => (
    <p ref={ref} className={cn('text-caption text-muted-foreground', truncate && 'truncate', className)} {...props} />
  ),
);
CardDescription.displayName = 'CardDescription';

export type CardLegendProps = React.HTMLAttributes<HTMLSpanElement>;

/**
 * A label set on the card's top edge, as a fieldset's legend sits on its border: one word that names what the card
 * holds when a header would take too much room (a chart's "SIGNALS"). Like a legend, its box starts at the
 * content's 12px inset, where the corner's curve ends, so its text sits 16px in. It hides the rim behind it with the
 * page's fill above the edge and the card's below. Make it the card's first child; a card with `clip` would cut it.
 */
export const CardLegend = React.forwardRef<HTMLSpanElement, CardLegendProps>(({ className, ...props }, ref) => (
  <span
    ref={ref}
    data-slot="card-legend"
    className={cn(
      'absolute top-0 left-3 -translate-y-1/2 px-1',
      textStyle({ variant: 'meta', tone: 'muted' }),
      'bg-[linear-gradient(to_bottom,var(--background)_50%,var(--card)_50%)]',
      className,
    )}
    {...props}
  />
));
CardLegend.displayName = 'CardLegend';

// Card Content component
// Stacks what it holds (fields, a list, a chart, a table) 16px apart, so a card never needs a wrapper to
// space its blocks. A compact card keeps 8px. A card that leads with a `CardIllustration` frames the plate
// evenly: the text under it sits as far from it as the card's 12px padding.
const cardContentVariants = cva(['flex flex-col', blocksGap, 'has-[>[data-slot=card-illustration]]:gap-3'], {
  variants: {
    density: {
      default: 'p-3',
      compact: 'gap-2 p-2',
    },
    bleed: {
      true: 'px-0',
      false: '',
    },
  },
  defaultVariants: {
    density: 'default',
    bleed: false,
  },
});

export type CardContentProps = React.HTMLAttributes<HTMLDivElement> &
  Omit<VariantProps<typeof cardContentVariants>, 'bleed'> & {
    /** Runs the content to the card's sides, for a chart or a table that draws its own margins. The top and
     * bottom padding stay. */
    bleed?: boolean;
  };

export const CardContent = React.forwardRef<HTMLDivElement, CardContentProps>(
  ({ className, density, bleed, ...props }, ref) => (
    <div
      ref={ref}
      data-slot="card-content"
      className={cn(cardContentVariants({ density, bleed }), className)}
      {...props}
    />
  ),
);
CardContent.displayName = 'CardContent';

// Card Footer component
export type CardFooterProps = React.HTMLAttributes<HTMLDivElement>;

export const CardFooter = React.forwardRef<HTMLDivElement, CardFooterProps>(({ className, ...props }, ref) => (
  <div ref={ref} className={cn('flex items-center gap-2 p-3 pt-0', className)} {...props} />
));
CardFooter.displayName = 'CardFooter';

export type CardIllustrationTone = 'destructive' | 'warning' | 'info' | 'success';

const illustrationToneClasses = {
  destructive: '[--illustration-accent:var(--destructive-indicator)]',
  warning: '[--illustration-accent:var(--warning-indicator)]',
  info: '[--illustration-accent:var(--info-indicator)]',
  success: '[--illustration-accent:var(--success-indicator)]',
} satisfies Record<CardIllustrationTone, string>;

export type CardIllustrationProps = React.ComponentProps<'div'> & {
  tone?: CardIllustrationTone;
};

export function CardIllustration({ className, tone = 'destructive', ...props }: CardIllustrationProps) {
  return (
    <div
      {...props}
      aria-hidden
      data-slot="card-illustration"
      className={cn(
        illustrationPlateStyle,
        illustrationToneClasses[tone],
        'h-20 overflow-hidden [&_[data-emphasis=grow-x]]:origin-left [&_[data-emphasis=grow-y]]:origin-bottom [&_[data-emphasis]]:transition-transform [&_[data-emphasis]]:duration-normal [&_[data-emphasis]]:ease-out-custom',
        className,
      )}
    />
  );
}

export type CardInsetProps = React.HTMLAttributes<HTMLElement> & {
  as?: React.ElementType;
  /**
   * Drops the 12px padding and the rules between rows, keeping the fill, radius and clip: for content that lays out
   * its own edge, such as a `Collapsible` whose trigger spans the box and whose content brings its own padding.
   */
  flush?: boolean;
};

export const CardInset = React.forwardRef<HTMLElement, CardInsetProps>(
  ({ className, as: Component = 'div', flush = false, ...props }, ref) => (
    <Component
      ref={ref}
      data-flush={flush || undefined}
      className={cn(
        fieldsOnNested,
        'overflow-hidden rounded-lg bg-nested',
        !flush && 'px-3 *:py-3 [&>*+*]:border-t [&>*+*]:border-separator',
        className,
      )}
      {...props}
    />
  ),
);
CardInset.displayName = 'CardInset';
