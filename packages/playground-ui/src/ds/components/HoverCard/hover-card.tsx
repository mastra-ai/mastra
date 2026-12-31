import { PreviewCard as PreviewCardPrimitive } from '@base-ui/react/preview-card';
import type { PreviewCardPopupProps, PreviewCardPositionerProps } from '@base-ui/react/preview-card';
import * as React from 'react';

import { FLOATING_POSITION_METHOD } from '@/ds/primitives/floating';
import { overlayPadding } from '@/ds/primitives/overlay-padding';
import type { OverlayPadding } from '@/ds/primitives/overlay-padding';
import { overlaySurfaceStyle } from '@/ds/primitives/raised-surface';
import { termClassName } from '@/ds/primitives/term';
import { cn } from '@/lib/utils';

const HoverCard = PreviewCardPrimitive.Root;

export type HoverCardTriggerProps = Omit<PreviewCardPrimitive.Trigger.Props, 'className'> & {
  className?: string;
};

// A bare trigger is a term with more behind it. A rendered element (a button, a link, a badge) keeps its own look.
const HoverCardTrigger = React.forwardRef<HTMLAnchorElement, HoverCardTriggerProps>(
  ({ className, delay = 250, ...props }, ref) => (
    <PreviewCardPrimitive.Trigger
      ref={ref}
      delay={delay}
      className={cn(props.render === undefined && cn('text-foreground', termClassName), className)}
      {...props}
    />
  ),
);
HoverCardTrigger.displayName = 'HoverCardTrigger';

type HoverCardContentPositionerProps = Omit<PreviewCardPositionerProps, keyof PreviewCardPopupProps>;

export type HoverCardContentProps = Omit<PreviewCardPopupProps, 'className'> &
  HoverCardContentPositionerProps & {
    className?: string;
    container?: HTMLElement | null;
    showArrow?: boolean;
    /** The inset around the content: `menu` for a list of options, `flush` for content that brings its own. */
    padding?: OverlayPadding;
  };

const HoverCardContent = React.forwardRef<HTMLDivElement, HoverCardContentProps>(
  (
    {
      className,
      children,
      side = 'top',
      align,
      sideOffset = 5,
      container,
      showArrow = true,
      padding = 'default',
      anchor,
      positionMethod = FLOATING_POSITION_METHOD,
      alignOffset,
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
    const positionerProps: HoverCardContentPositionerProps = {
      side,
      align,
      sideOffset,
      anchor,
      positionMethod,
      alignOffset,
      collisionBoundary,
      collisionPadding,
      sticky,
      arrowPadding,
      disableAnchorTracking,
      collisionAvoidance,
    };

    return (
      <PreviewCardPrimitive.Portal container={container ?? undefined}>
        <PreviewCardPrimitive.Positioner className="z-50 data-[anchor-hidden]:hidden" {...positionerProps}>
          <PreviewCardPrimitive.Popup
            ref={ref}
            className={cn(
              'w-auto max-w-100 origin-[var(--transform-origin)] rounded-xl text-caption text-foreground',
              overlayPadding[padding],
              overlaySurfaceStyle,
              'data-[closed]:animate-out data-[closed]:fade-out-0 data-[closed]:zoom-out-95 data-[open]:animate-in data-[open]:fade-in-0 data-[open]:zoom-in-95',
              'data-[side=bottom]:slide-in-from-top-1 data-[side=left]:slide-in-from-right-1 data-[side=right]:slide-in-from-left-1 data-[side=top]:slide-in-from-bottom-1',
              'motion-reduce:data-[closed]:animate-none motion-reduce:data-[open]:animate-none',
              className,
            )}
            {...props}
          >
            {children}
            {showArrow && <PreviewCardPrimitive.Arrow className="fill-popover" />}
          </PreviewCardPrimitive.Popup>
        </PreviewCardPrimitive.Positioner>
      </PreviewCardPrimitive.Portal>
    );
  },
);
HoverCardContent.displayName = 'HoverCardContent';

export { HoverCard, HoverCardTrigger, HoverCardContent };
