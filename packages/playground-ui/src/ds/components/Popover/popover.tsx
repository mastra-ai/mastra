import { Popover as PopoverPrimitive } from '@base-ui/react/popover';
import type { PopoverPopupProps, PopoverPositionerProps } from '@base-ui/react/popover';
import * as React from 'react';

import { FLOATING_POSITION_METHOD } from '@/ds/primitives/floating';
import { overlayPadding } from '@/ds/primitives/overlay-padding';
import type { OverlayPadding } from '@/ds/primitives/overlay-padding';
import { usePortalContainer } from '@/ds/primitives/portal-container';
import { overlaySurfaceStyle } from '@/ds/primitives/raised-surface';
import { resolveTriggerRender } from '@/ds/primitives/trigger-button';
import type { TriggerButtonProps } from '@/ds/primitives/trigger-button';
import { cn } from '@/lib/utils';

const Popover = PopoverPrimitive.Root;

export type PopoverTriggerProps = Omit<PopoverPrimitive.Trigger.Props, 'className'> & TriggerButtonProps;

/**
 * The button that opens the popover. Renders a design-system `<Button>` by
 * default, so it takes Button's `variant` / `size` / `tooltip`. Pass `render`
 * to project the behavior onto your own element (then the look is yours).
 */
const PopoverTrigger = React.forwardRef<HTMLButtonElement, PopoverTriggerProps>(
  ({ className, asChild, render, children, variant, size, tooltip, grip, ...props }, ref) => {
    const resolved = resolveTriggerRender({ render, asChild, children, variant, size, tooltip, grip, className });

    return (
      <PopoverPrimitive.Trigger ref={ref} className={resolved.className} render={resolved.render} {...props}>
        {resolved.children}
      </PopoverPrimitive.Trigger>
    );
  },
);
PopoverTrigger.displayName = 'PopoverTrigger';

type PopoverContentPositionerProps = Omit<PopoverPositionerProps, keyof PopoverPopupProps>;

type PopoverContentProps = PopoverPopupProps &
  PopoverContentPositionerProps & {
    /** Optional portal container, forwarded to `Popover.Portal`. */
    container?: HTMLElement | null;
    /** The inset around the content: `menu` for a list of options, `flush` for content that brings its own. */
    padding?: OverlayPadding;
    /**
     * Lays the content out as one column clipped at the popup's corners, so a part inside can take the height
     * left and scroll on its own (a panel with a header over a scrolling body).
     */
    fill?: boolean;
    /** Eases the popup between sizes when its size changes (a panel that grows from compact to full). */
    animateSize?: boolean;
    /**
     * For content made of cards with their own surface. The popup drops its edge and shadow, and shows the page's
     * fill between the cards, so what it covers doesn't.
     */
    cards?: boolean;
  };

const PopoverContent = React.forwardRef<HTMLDivElement, PopoverContentProps>(
  (
    {
      className,
      container,
      padding,
      fill = false,
      animateSize = false,
      cards = false,
      align = 'center',
      alignOffset = 0,
      side = 'bottom',
      sideOffset = 4,
      anchor,
      positionMethod = FLOATING_POSITION_METHOD,
      collisionBoundary,
      collisionPadding,
      sticky,
      arrowPadding,
      disableAnchorTracking,
      collisionAvoidance,
      ...props
    },
    ref,
  ) => {
    const classNameString = typeof className === 'string' ? className : undefined;
    // Default to the nearest SideDialog/Drawer popup so the content stays
    // interactive inside a modal drawer; an explicit `container` still wins.
    const resolvedContainer = usePortalContainer(container);
    const positionerProps: PopoverContentPositionerProps = {
      align,
      alignOffset,
      side,
      sideOffset,
      anchor,
      positionMethod,
      collisionBoundary,
      collisionPadding,
      sticky,
      arrowPadding,
      disableAnchorTracking,
      collisionAvoidance,
    };

    return (
      <PopoverPrimitive.Portal container={resolvedContainer}>
        <PopoverPrimitive.Positioner className="z-50 outline-none" {...positionerProps}>
          <PopoverPrimitive.Popup
            ref={ref}
            data-slot="popover-content"
            className={cn(
              // `scrollbar-inset-xl`: a flush (`p-0`) popover's ScrollArea reaches the corners.
              'z-50 w-72 origin-[var(--transform-origin)] rounded-xl text-foreground scrollbar-inset-xl focus-visible:outline-hidden',
              cards ? 'bg-background' : overlaySurfaceStyle,
              'data-[closed]:animate-out data-[closed]:fade-out-0 data-[closed]:zoom-out-95 data-[open]:animate-in data-[open]:fade-in-0 data-[open]:zoom-in-95',
              'data-[side=bottom]:slide-in-from-top-1 data-[side=left]:slide-in-from-right-1 data-[side=right]:slide-in-from-left-1 data-[side=top]:slide-in-from-bottom-1',
              // Without `padding`, a padding class from a design-system part still replaces the default inset.
              padding
                ? overlayPadding[padding]
                : classNameString && /\bp[trblxy]?-\S+/.test(classNameString)
                  ? false
                  : overlayPadding.default,
              fill && 'flex flex-col overflow-hidden',
              animateSize &&
                'transition-[width,height] duration-360 ease-out-custom [interpolate-size:allow-keywords] motion-reduce:transition-none',
              className,
            )}
            {...props}
          />
        </PopoverPrimitive.Positioner>
      </PopoverPrimitive.Portal>
    );
  },
);
PopoverContent.displayName = 'PopoverContent';

function HoverPopover({
  children,
  ...props
}: Omit<React.ComponentProps<typeof Popover>, 'children'> & { children?: React.ReactNode }) {
  const [open, setOpen] = React.useState(false);
  const timeoutRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const handleOpen = React.useCallback(() => {
    clearTimeout(timeoutRef.current);
    setOpen(true);
  }, []);

  const handleClose = React.useCallback(() => {
    timeoutRef.current = setTimeout(() => setOpen(false), 150);
  }, []);

  React.useEffect(() => () => clearTimeout(timeoutRef.current), []);

  return (
    <Popover open={open} onOpenChange={setOpen} {...props}>
      <span
        onMouseEnter={handleOpen}
        onMouseLeave={handleClose}
        onFocusCapture={handleOpen}
        onBlurCapture={handleClose}
        style={{ display: 'contents' }}
      >
        {children}
      </span>
    </Popover>
  );
}

export { Popover, PopoverTrigger, PopoverContent, HoverPopover };
