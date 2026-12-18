import { Drawer as DrawerPrimitive } from '@base-ui/react/drawer';
import * as React from 'react';

import { Button } from '@/ds/components/Button';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { PortalContainerProvider } from '@/ds/primitives/portal-container';
import { dialogSurfaceStyle, frameFillStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';

// Swipe/stack transforms live in drawer.css — unreadable as Tailwind arbitrary values.
import './drawer.css';

export type DrawerSide = 'top' | 'right' | 'bottom' | 'left';
/**
 * Width of a left/right drawer. `md` is a detail panel (36rem) that narrows with `depth`; `half`, `wide` (80%) and
 * `full` are for multi-column content, each `depth` level trimming them so a same-size parent still peeks out.
 */
export type DrawerSize = 'md' | 'half' | 'wide' | 'full';
export type DrawerDepth = 1 | 2 | 3;

// `side` = anchor edge; Base UI's `swipeDirection` = dismissal gesture (bottom sheet swipes `down`).
const sideToSwipeDirection: Record<DrawerSide, 'up' | 'down' | 'left' | 'right'> = {
  top: 'up',
  bottom: 'down',
  left: 'left',
  right: 'right',
};

type DrawerModal = NonNullable<DrawerPrimitive.Root.Props['modal']>;

type DrawerContextValue = {
  side: DrawerSide;
  modal: DrawerModal;
};

const DrawerContext = React.createContext<DrawerContextValue>({ side: 'bottom', modal: true });

const useDrawerContext = () => React.useContext(DrawerContext);

export type DrawerProps<Payload = unknown> = Omit<DrawerPrimitive.Root.Props<Payload>, 'swipeDirection' | 'modal'> & {
  /**
   * Edge the drawer is anchored to. Defaults to `bottom`. A left/right drawer is a floating panel inset from the
   * page edges; a top/bottom drawer is a sheet attached to its edge.
   */
  side?: DrawerSide;
  /**
   * `false` leaves the page behind interactive: no backdrop, and a click outside doesn't close the drawer. For a
   * panel that follows a selection on the page, like the details of the row the user clicks. Defaults to `true`.
   */
  modal?: DrawerModal;
};

function Drawer<Payload = unknown>({
  side = 'bottom',
  modal = true,
  disablePointerDismissal,
  children,
  ...props
}: DrawerProps<Payload>) {
  const contextValue = React.useMemo<DrawerContextValue>(() => ({ side, modal }), [side, modal]);

  return (
    <DrawerContext.Provider value={contextValue}>
      <DrawerPrimitive.Root
        swipeDirection={sideToSwipeDirection[side]}
        modal={modal}
        disablePointerDismissal={disablePointerDismissal ?? modal === false}
        {...props}
      >
        {children}
      </DrawerPrimitive.Root>
    </DrawerContext.Provider>
  );
}
Drawer.displayName = 'Drawer';

// Generic (not `forwardRef`) so `handle` / `payload` stay type-safe on detached triggers.
type DrawerTriggerProps<Payload = unknown> = DrawerPrimitive.Trigger.Props<Payload> & {
  /** @deprecated Use Base UI's native `render` prop instead for stronger composition typing. */
  asChild?: boolean;
};

function DrawerTrigger<Payload = unknown>({ asChild, children, ...props }: DrawerTriggerProps<Payload>) {
  const renderProps = asChild && React.isValidElement(children) ? { render: children as React.ReactElement } : {};

  return (
    <DrawerPrimitive.Trigger {...renderProps} {...props}>
      {asChild ? undefined : children}
    </DrawerPrimitive.Trigger>
  );
}
DrawerTrigger.displayName = 'DrawerTrigger';

type DrawerCloseProps = DrawerPrimitive.Close.Props & {
  /** @deprecated Use Base UI's native `render` prop instead for stronger composition typing. */
  asChild?: boolean;
};

const DrawerClose = React.forwardRef<HTMLButtonElement, DrawerCloseProps>(({ asChild, children, ...props }, ref) => {
  const renderProps = asChild && React.isValidElement(children) ? { render: children as React.ReactElement } : {};

  return (
    <DrawerPrimitive.Close ref={ref} {...renderProps} {...props}>
      {asChild ? undefined : children}
    </DrawerPrimitive.Close>
  );
});
DrawerClose.displayName = 'DrawerClose';

const DrawerProvider = DrawerPrimitive.Provider;
const DrawerIndent = DrawerPrimitive.Indent;
const DrawerIndentBackground = DrawerPrimitive.IndentBackground;
const DrawerSwipeArea = DrawerPrimitive.SwipeArea;
// Inner region of a sheet where pointer drags select text / scroll instead of swiping the drawer closed.
const DrawerInteractive = DrawerPrimitive.Content;

// Inner-content fade while a nested drawer covers the parent. Off the popup itself so border/shadow stay crisp.
const nestedFadeClass = cn(
  'transition-opacity duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:duration-0',
  'group-data-[nested-drawer-open]/popup:opacity-0',
);

// A top/bottom sheet: attached to its edge, with a 3rem bleed past it (drawer.css) so a swipe never shows a gap.
const sheetPopupClass = cn(
  'drawer-popup group/popup relative z-50 box-border flex w-full [touch-action:auto] flex-col overflow-y-auto overscroll-x-none overscroll-y-contain will-change-transform outline-none',
  'text-foreground',
  dialogSurfaceStyle,
  'h-[var(--drawer-height,auto)] max-h-[calc(85vh_+_3rem)]',
  'data-[swiping]:select-none',
  "after:pointer-events-none after:absolute after:inset-0 after:bg-transparent after:transition-[background-color] after:duration-[450ms] after:content-['']",
  'data-[nested-drawer-open]:after:bg-black/25',
);

const sheetSideClass = {
  bottom: '-mb-12 rounded-t-xl pb-12',
  top: '-mt-12 rounded-b-xl pt-12',
} as const;

const SIDE_DEPTH_WIDTH = { 1: 'w-xl', 2: 'w-lg', 3: 'w-md' } as const;
const SIDE_SIZE_WIDTH = { half: 'w-1/2', wide: 'w-4/5', full: 'w-full' } as const;
const SIDE_SIZE_PERCENT = { half: '50%', wide: '80%', full: '100%' } as const;
// Each extra depth level trims a stacked non-`md` drawer so the parent peeks out beneath it.
const DEPTH_PEEK_REM = 1.5;

/** The side panel's width: a host's own `width`, else the `size` class, trimmed by `depth`. */
function sidePanelWidth(size: DrawerSize, depth: DrawerDepth, width: string | undefined) {
  if (width) return { style: width };
  if (size === 'md') return { className: SIDE_DEPTH_WIDTH[depth] };
  if (depth === 1) return { className: SIDE_SIZE_WIDTH[size] };
  return {
    className: SIDE_SIZE_WIDTH[size],
    style: `calc(${SIDE_SIZE_PERCENT[size]} - ${(depth - 1) * DEPTH_PEEK_REM}rem)`,
  };
}

const DrawerHandleBar = () => (
  <div
    aria-hidden
    data-slot="drawer-handle"
    className={cn('mx-auto my-2 h-1 w-12 shrink-0 rounded-full bg-muted', nestedFadeClass)}
  />
);
DrawerHandleBar.displayName = 'DrawerHandleBar';

// The panel itself is swipe-exempt (text selection, scrolling, controls), so a touch screen swipes it closed from
// this grip on its inner edge.
const DrawerSideHandle = ({ side }: { side: 'left' | 'right' }) => (
  <div
    aria-hidden
    data-slot="drawer-side-handle"
    className={cn(
      'pointer-events-auto absolute top-1/2 z-10 flex h-20 w-5 -translate-y-1/2 cursor-ew-resize touch-none items-center justify-center select-none lg:hidden',
      side === 'right' ? 'left-0' : 'right-0',
    )}
  >
    <div className="h-10 w-1 rounded-full bg-border-strong" />
  </div>
);
DrawerSideHandle.displayName = 'DrawerSideHandle';

type DrawerContentProps = Omit<DrawerPrimitive.Popup.Props, 'className' | 'children' | 'style'> & {
  /** Classes for the panel (left/right) or the sheet (top/bottom). */
  className?: string;
  style?: React.CSSProperties;
  children?: React.ReactNode;
  /** Shows the built-in top-right close button. Defaults to `true`. */
  showCloseButton?: boolean;
  /** Keeps the drawer's content mounted while it's closed. */
  keepMounted?: boolean;
  /**
   * Keeps the last row of a bottom sheet clear of the phone's home indicator: the bottom inset becomes the
   * safe-area inset, at least 12px. For content that runs to the bottom edge, like a list of options.
   */
  safeArea?: boolean;
  /** Width of a left/right drawer. Defaults to `md`. Changing it while open animates the width. */
  size?: DrawerSize;
  /**
   * A CSS width in place of the one `size` sets, for content that needs a given room, e.g. `56rem` for a header
   * row or `max(50%, 86rem)`. `depth` doesn't trim it, and the drawer never outgrows the screen.
   */
  width?: string;
  /**
   * Elevation when several sibling drawers are open at once (not nested in the React tree, so Base UI's own
   * stacking doesn't apply). A deeper drawer is narrower so the one beneath peeks out. Siblings stack in mount
   * order: render the deeper drawer after the shallower one.
   */
  depth?: DrawerDepth;
};

// Portal + backdrop + viewport + popup. A left/right drawer is a panel floating 16px off the page edges; a
// top/bottom drawer is a sheet with a grab handle.
const DrawerContent = React.forwardRef<HTMLDivElement, DrawerContentProps>(
  (
    {
      className,
      style,
      children,
      showCloseButton = true,
      keepMounted,
      safeArea = false,
      size = 'md',
      width,
      depth = 1,
      ...props
    },
    ref,
  ) => {
    const { side, modal } = useDrawerContext();
    // Mount point for nested popups (Select, Popover, …): inside Base UI's modal focus region, so a
    // `document.body` portal can't leave them unclickable, and swipe-exempt, so a `pointerdown` on an option
    // doesn't start a drawer swipe that swallows the click. See `portal-container.tsx`.
    const [portalHost, setPortalHost] = React.useState<HTMLDivElement | null>(null);
    const portalTarget = (
      <DrawerInteractive render={<div ref={setPortalHost} className="pointer-events-auto absolute" />} />
    );
    const closeButton = showCloseButton && <DrawerCloseButton className="absolute top-3 right-3 z-10" />;

    if (side === 'left' || side === 'right') {
      const panelWidth = sidePanelWidth(size, depth, width);

      return (
        <DrawerPrimitive.Portal keepMounted={keepMounted}>
          {/* Lighter than the shared `--scrim`: a side panel keeps the page beneath readable. */}
          {modal !== false && <DrawerPrimitive.Backdrop className="drawer-backdrop fixed inset-0 z-50 bg-scrim/30" />}
          <DrawerPrimitive.Viewport data-slot="drawer-viewport" className="pointer-events-none fixed inset-0 z-50">
            <DrawerPrimitive.Popup
              ref={ref}
              data-slot="drawer-popup"
              data-side={side}
              data-depth={depth}
              data-size={width ? undefined : size}
              className={cn(
                'drawer-popup drawer-popup-side fixed inset-y-0 z-50 flex max-w-full p-2 outline-none sm:p-4',
                side === 'right' ? 'right-0' : 'left-0',
                panelWidth.className,
              )}
              style={{ ...style, width: panelWidth.style }}
              {...props}
            >
              {portalTarget}
              <DrawerSideHandle side={side} />
              <PortalContainerProvider container={portalHost}>
                <DrawerInteractive
                  render={<section />}
                  data-slot="drawer-content"
                  className={cn(
                    'pointer-events-auto relative flex max-h-full w-full flex-col overflow-hidden rounded-xl p-px text-foreground shadow-overlay',
                    frameFillStyle,
                    '[&>form]:flex [&>form]:min-h-0 [&>form]:flex-1 [&>form]:flex-col [&>form]:gap-0',
                    className,
                  )}
                >
                  {closeButton}
                  {children}
                </DrawerInteractive>
              </PortalContainerProvider>
            </DrawerPrimitive.Popup>
          </DrawerPrimitive.Viewport>
        </DrawerPrimitive.Portal>
      );
    }

    // The sheet pads its 3rem swipe bleed below the screen edge; `safeArea` swaps that padding for the safe-area
    // inset and fills the bleed with an element instead.
    const clearsHomeIndicator = safeArea && side === 'bottom';

    return (
      <DrawerPrimitive.Portal keepMounted={keepMounted}>
        {modal !== false && (
          <DrawerPrimitive.Backdrop className="drawer-backdrop fixed inset-0 z-50 bg-scrim backdrop-blur-xs" />
        )}
        <DrawerPrimitive.Viewport
          data-slot="drawer-viewport"
          className={cn(
            'fixed inset-0 z-50 flex justify-center',
            side === 'top' ? 'items-start' : 'items-end',
            modal === false && 'pointer-events-none',
          )}
        >
          <DrawerPrimitive.Popup
            ref={ref}
            data-slot="drawer-popup"
            data-side={side}
            className={cn(
              sheetPopupClass,
              sheetSideClass[side],
              modal === false && 'pointer-events-auto',
              clearsHomeIndicator && 'pb-[max(0.75rem,env(safe-area-inset-bottom))]',
              className,
            )}
            style={style}
            {...props}
          >
            {portalTarget}
            {side === 'bottom' && <DrawerHandleBar />}
            <PortalContainerProvider container={portalHost}>
              <div
                data-slot="drawer-content"
                className={cn(
                  'relative flex min-h-0 flex-1 flex-col',
                  '[&>form]:flex [&>form]:min-h-0 [&>form]:flex-1 [&>form]:flex-col [&>form]:gap-0',
                  nestedFadeClass,
                )}
              >
                {closeButton}
                {children}
              </div>
            </PortalContainerProvider>
            {clearsHomeIndicator && <div aria-hidden data-slot="drawer-bleed" className="h-12 shrink-0" />}
            {side === 'top' && <DrawerHandleBar />}
          </DrawerPrimitive.Popup>
        </DrawerPrimitive.Viewport>
      </DrawerPrimitive.Portal>
    );
  },
);
DrawerContent.displayName = 'DrawerContent';

/** The drawer's X. Goes at the right end of a hand-built header; `DrawerContent` already renders one. */
const DrawerCloseButton = ({ className }: { className?: string }) => (
  <DrawerClose asChild>
    <Button type="button" variant="ghost" size="icon-sm" className={cn('shrink-0', className)} aria-label="Close">
      <IconCrossMedium />
    </Button>
  </DrawerClose>
);
DrawerCloseButton.displayName = 'DrawerCloseButton';

type DrawerEdgeProps = React.HTMLAttributes<HTMLDivElement> & {
  /** Draws a rule between this part and the body, which scrolls under it. */
  divided?: boolean;
};

const DrawerHeader = ({ className, divided = false, ...props }: DrawerEdgeProps) => (
  <div
    data-slot="drawer-header"
    className={cn('flex flex-col gap-0.5 p-3 pr-12 text-left', divided && 'border-b border-border', className)}
    {...props}
  />
);
DrawerHeader.displayName = 'DrawerHeader';

const DrawerFooter = ({ className, divided = false, ...props }: DrawerEdgeProps) => (
  <div
    data-slot="drawer-footer"
    className={cn(
      'mt-auto flex flex-col-reverse gap-1.5 p-3 sm:flex-row sm:justify-end',
      divided && 'border-t border-border',
      className,
    )}
    {...props}
  />
);
DrawerFooter.displayName = 'DrawerFooter';

// The body scrolls on its own, like DialogBody, so the header and footer stay put. A body taller than the drawer
// no longer scrolls the whole popup.
const DrawerBody = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    data-slot="drawer-body"
    className={cn('min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-3', className)}
    {...props}
  />
);
DrawerBody.displayName = 'DrawerBody';

type DrawerTitleProps = Omit<DrawerPrimitive.Title.Props, 'className'> & {
  className?: string;
};

const DrawerTitle = React.forwardRef<HTMLHeadingElement, DrawerTitleProps>(({ className, ...props }, ref) => (
  <DrawerPrimitive.Title ref={ref} className={cn('text-subheading text-foreground', className)} {...props} />
));
DrawerTitle.displayName = 'DrawerTitle';

type DrawerDescriptionProps = Omit<DrawerPrimitive.Description.Props, 'className'> & {
  className?: string;
};

const DrawerDescription = React.forwardRef<HTMLParagraphElement, DrawerDescriptionProps>(
  ({ className, ...props }, ref) => (
    <DrawerPrimitive.Description ref={ref} className={cn('text-caption text-muted-foreground', className)} {...props} />
  ),
);
DrawerDescription.displayName = 'DrawerDescription';

export {
  Drawer,
  DrawerTrigger,
  DrawerClose,
  DrawerCloseButton,
  DrawerContent,
  DrawerHeader,
  DrawerFooter,
  DrawerBody,
  DrawerTitle,
  DrawerDescription,
  DrawerProvider,
  DrawerIndent,
  DrawerIndentBackground,
  DrawerSwipeArea,
  DrawerInteractive,
};

export type { DrawerTriggerProps, DrawerCloseProps, DrawerContentProps, DrawerTitleProps, DrawerDescriptionProps };
