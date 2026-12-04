import { cva } from 'class-variance-authority';
import type { VariantProps } from 'class-variance-authority';
import * as React from 'react';
import { surfaceRimFocus } from '@/ds/primitives/form-element';
import { illustrationPlateStyle } from '@/ds/primitives/illustration-plate';
import { fieldsOnNested, raisedSurfaceStyle, surfaceStateLayerStyle } from '@/ds/primitives/raised-surface';
import { blocksGap, titleGap } from '@/ds/primitives/stack';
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
    },
  },
);

export type CardProps = React.HTMLAttributes<HTMLDivElement> &
  VariantProps<typeof cardVariants> & {
    as?: React.ElementType;
  };

export const Card = React.forwardRef<HTMLDivElement, CardProps>(
  ({ className, elevation, interactive, as, ...props }, ref) => {
    const Component = as || (interactive ? 'button' : 'div');

    return (
      <Component
        ref={ref}
        type={Component === 'button' ? 'button' : undefined}
        className={cn(cardVariants({ elevation, interactive }), className)}
        {...props}
      />
    );
  },
);
Card.displayName = 'Card';

export type CardLinkProps = Omit<React.ComponentPropsWithoutRef<'a'>, 'href'> &
  Omit<VariantProps<typeof cardVariants>, 'interactive'> & {
    href: string;
    LinkComponent?: LinkComponent;
  };

export function CardLink({ className, elevation, LinkComponent: Link = 'a', ...props }: CardLinkProps) {
  return <Link className={cn(cardVariants({ elevation, interactive: true }), className)} {...props} />;
}

// Card Header component
// `stacked` (default): title over description, no bottom padding. The CardContent below brings its own 12px,
// so the title sits 12px from the top, the sides and the content alike. A `CardAction` takes a second column
// beside the title.
// `bar`: one row (a title beside tabs or a status) closed by a hairline, like a toolbar on top of the card.
const cardHeaderVariants = cva('px-3', {
  variants: {
    variant: {
      stacked: [
        'grid auto-rows-min pt-3 has-[>[data-slot=card-action]]:grid-cols-[minmax(0,1fr)_auto] has-[>[data-slot=card-action]]:gap-x-3',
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
// corners and positions what it holds, so a `GrainFill` or an image fills it. The caller sets its height.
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
export type CardTitleProps = React.HTMLAttributes<HTMLHeadingElement>;

export const CardTitle = React.forwardRef<HTMLHeadingElement, CardTitleProps>(({ className, ...props }, ref) => (
  <h3 ref={ref} className={cn('text-subheading text-foreground', className)} {...props} />
));
CardTitle.displayName = 'CardTitle';

// Card Description component
export type CardDescriptionProps = React.HTMLAttributes<HTMLParagraphElement>;

export const CardDescription = React.forwardRef<HTMLParagraphElement, CardDescriptionProps>(
  ({ className, ...props }, ref) => (
    <p ref={ref} className={cn('text-caption text-muted-foreground', className)} {...props} />
  ),
);
CardDescription.displayName = 'CardDescription';

// Card Content component
// Stacks what it holds (fields, a list, a chart, a table) 16px apart, so a card never needs a wrapper to
// space its blocks. A compact card keeps 8px.
const cardContentVariants = cva(['flex flex-col', blocksGap], {
  variants: {
    density: {
      default: 'p-3',
      compact: 'gap-2 p-2',
    },
  },
  defaultVariants: {
    density: 'default',
  },
});

export type CardContentProps = React.HTMLAttributes<HTMLDivElement> & VariantProps<typeof cardContentVariants>;

export const CardContent = React.forwardRef<HTMLDivElement, CardContentProps>(
  ({ className, density, ...props }, ref) => (
    <div ref={ref} className={cn(cardContentVariants({ density }), className)} {...props} />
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
};

export const CardInset = React.forwardRef<HTMLElement, CardInsetProps>(
  ({ className, as: Component = 'div', ...props }, ref) => (
    <Component
      ref={ref}
      className={cn(
        fieldsOnNested,
        'overflow-hidden rounded-lg bg-nested px-3 *:py-3 [&>*+*]:border-t [&>*+*]:border-separator',
        className,
      )}
      {...props}
    />
  ),
);
CardInset.displayName = 'CardInset';
