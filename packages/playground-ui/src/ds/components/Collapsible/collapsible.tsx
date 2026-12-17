import { Collapsible as CollapsiblePrimitive } from '@base-ui/react/collapsible';
import React from 'react';
import { textStyle } from '@/ds/primitives/text';
import type { TextStyleProps } from '@/ds/primitives/text';
import { transitions, focusRing, focusRingInset } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

type CollapsibleProps = Omit<CollapsiblePrimitive.Root.Props, 'className'> & {
  className?: string;
};

const Collapsible = React.forwardRef<HTMLDivElement, CollapsibleProps>(({ className, ...props }, ref) => (
  <CollapsiblePrimitive.Root
    ref={ref}
    data-slot="collapsible"
    className={cn(
      // A filling content takes the height its trigger leaves, so the root stacks them in a column.
      'has-[>[data-fill]]:flex has-[>[data-fill]]:flex-col',
      // A subgrid content hands the grid's columns down through the root too.
      'has-[>[data-subgrid]]:col-span-full has-[>[data-subgrid]]:grid has-[>[data-subgrid]]:grid-cols-subgrid',
      className,
    )}
    {...props}
  />
));
Collapsible.displayName = 'Collapsible';

// Padding that makes the trigger's hit area the whole header row it sits in. It takes the corners of what it
// fills, so its focus ring follows a card's.
const triggerInsets = {
  sm: 'rounded-[inherit] px-3 py-2',
  md: 'rounded-[inherit] px-4 py-3',
  lg: 'rounded-[inherit] px-6 py-4',
};

type CollapsibleTriggerProps = Omit<CollapsiblePrimitive.Trigger.Props, 'className'> &
  Pick<TextStyleProps, 'variant' | 'tone'> & {
    className?: string;
    /**
     * Pads the trigger so it fills the header row it opens: `sm` 12×8px (a row in a card), `md` 16×12px (a
     * panel's section), `lg` 24×16px (a settings row). Its focus ring is drawn inside, so a clipping panel keeps it.
     */
    inset?: keyof typeof triggerInsets;
    /** @deprecated Use Base UI's native `render` prop instead for stronger composition typing. */
    asChild?: boolean;
  };

const CollapsibleTrigger = React.forwardRef<HTMLButtonElement, CollapsibleTriggerProps>(
  ({ className, asChild, children, variant, tone, inset, ...props }, ref) => {
    const renderProps = asChild && React.isValidElement(children) ? { render: children as React.ReactElement } : {};
    // A bare trigger is a row that lays its chevron and label out on one line. A rendered element keeps its own
    // layout.
    const ownsLayout = !asChild && props.render === undefined;

    return (
      <CollapsiblePrimitive.Trigger
        ref={ref}
        data-slot="collapsible-trigger"
        className={cn(
          ownsLayout && 'flex cursor-pointer items-center gap-1.5 text-left disabled:cursor-not-allowed',
          inset && triggerInsets[inset],
          textStyle({ variant, tone }),
          '-outline-offset-2',
          transitions.colors,
          inset ? focusRingInset : focusRing,
          'hover:text-foreground',
          className,
        )}
        {...renderProps}
        {...props}
      >
        {asChild ? undefined : children}
      </CollapsiblePrimitive.Trigger>
    );
  },
);
CollapsibleTrigger.displayName = 'CollapsibleTrigger';

// The space between the trigger and the content, by what the trigger is to the content (the spacing ladder's
// roles). It pads the top of the content, so it opens and closes with it.
const contentGaps = {
  title: 'pt-1',
  field: 'pt-2',
  list: 'pt-3',
  blocks: 'pt-4',
};

type CollapsibleContentProps = Omit<CollapsiblePrimitive.Panel.Props, 'className'> & {
  className?: string;
  /** Stretch the content to the space its parent leaves, so a scroll area inside can fill it. */
  fill?: boolean;
  /**
   * Space above the content: `title` 4px (a heading over its lines), `field` 8px (a label over its field),
   * `list` 12px (a row over the list it opens), `blocks` 16px (a section over its blocks). Default: none.
   */
  gap?: keyof typeof contentGaps;
  /** A rule between the trigger and the content, for a trigger that heads a card or a panel. */
  divided?: boolean;
  /** Indents the content behind a guide line, for fields that belong to the one that opens them. */
  nested?: boolean;
  /**
   * Lines the content up with the grid the collapsible sits in: the collapsible and the panel span every column
   * as subgrids, so the rows inside share the columns of the rows around them. The children are the panel's grid
   * items.
   */
  subgrid?: boolean;
};

const panelClassNames = {
  measured:
    'duration-normal h-[var(--collapsible-panel-height)] transition-[height] ease-out-custom data-[ending-style]:h-0 data-[starting-style]:h-0',
  fill: 'duration-normal grid min-h-0 grid-rows-[1fr] transition-[grid-template-rows] ease-out-custom data-[ending-style]:grid-rows-[0fr] data-[starting-style]:grid-rows-[0fr]',
};

const CollapsibleContent = React.forwardRef<HTMLDivElement, CollapsibleContentProps>(
  ({ className, children, fill = false, gap, divided = false, nested = false, subgrid = false, ...props }, ref) => (
    // Base UI animates the panel's `height` between 0 and `--collapsible-panel-height`.
    // Padding/margin/borders must live on an inner wrapper — if applied to the panel
    // itself they keep it from collapsing to 0, which makes the animation jump.
    <CollapsiblePrimitive.Panel
      ref={ref}
      data-slot="collapsible-content"
      data-fill={fill || undefined}
      data-subgrid={subgrid || undefined}
      className={cn(
        'overflow-hidden motion-reduce:transition-none',
        fill ? panelClassNames.fill : panelClassNames.measured,
        subgrid && 'col-span-full grid grid-cols-subgrid',
      )}
      {...props}
    >
      <div
        className={cn(
          // A subgrid panel gives its children to the grid, so the wrapper steps out of the way.
          subgrid && 'contents',
          // A filling panel stacks its content, so a scroll area inside takes the rest with `flex-1`.
          fill && 'flex min-h-0 flex-col overflow-hidden',
          gap && contentGaps[gap],
          divided && 'border-t border-border',
          nested && 'border-l border-border pl-4',
          className,
        )}
      >
        {children}
      </div>
    </CollapsiblePrimitive.Panel>
  ),
);
CollapsibleContent.displayName = 'CollapsibleContent';

export { Collapsible, CollapsibleTrigger, CollapsibleContent };
