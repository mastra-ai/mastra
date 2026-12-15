import { Drawer as DrawerPrimitive } from '@base-ui/react/drawer';
import { cva } from 'class-variance-authority';
import type { VariantProps } from 'class-variance-authority';
import * as React from 'react';

import { Button } from '@/ds/components/Button';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { dialogSurfaceStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';

// Swipe/stack transforms live in drawer.css — unreadable as Tailwind arbitrary values.
import './drawer.css';

export type DrawerSide = 'top' | 'right' | 'bottom' | 'left';
// Width of left/right drawers: `md` keeps each variant's width (20rem default, 32rem floating).
export type DrawerSize = 'md' | 'lg' | 'xl';

const drawerBackdropVariants = cva('drawer-backdrop fixed inset-0 z-50', {
  variants: {
    overlay: {
      visible: 'bg-scrim backdrop-blur-xs',
      transparent: 'bg-transparent',
      none: 'hidden',
    },
  },
  defaultVariants: {
    overlay: 'visible',
  },
});

const drawerViewportVariants = cva('fixed z-50 flex', {
  variants: {
    side: {
      top: 'items-start justify-center',
      bottom: 'items-end justify-center',
      left: 'items-stretch justify-start',
      right: 'items-stretch justify-end',
    },
    layout: {
      default: 'inset-0',
      floating: 'p-2 sm:p-3',
      floatingOverlay: 'inset-0 p-2 sm:p-3',
    },
    size: {
      md: '',
      lg: '',
      xl: '',
    },
  },
  // A floating drawer without an overlay sizes its viewport to the popup plus the `p-2 sm:p-3` gutter.
  compoundVariants: [
    {
      side: 'right',
      layout: 'floating',
      className: 'inset-y-0 right-0 max-w-full',
    },
    {
      side: 'left',
      layout: 'floating',
      className: 'inset-y-0 left-0 max-w-full',
    },
    {
      side: ['left', 'right'],
      layout: 'floating',
      size: 'md',
      className: 'w-[calc(32rem+1.5rem)] sm:w-[calc(32rem+2rem)]',
    },
    {
      side: ['left', 'right'],
      layout: 'floating',
      size: 'lg',
      className: 'w-[calc(42rem+1.5rem)] sm:w-[calc(42rem+2rem)]',
    },
    {
      side: ['left', 'right'],
      layout: 'floating',
      size: 'xl',
      className: 'w-[calc(56rem+1.5rem)] sm:w-[calc(56rem+2rem)]',
    },
    {
      side: 'bottom',
      layout: 'floating',
      className: 'inset-x-0 bottom-0 h-[calc(85dvh+1.5rem)] max-h-full sm:h-[calc(85dvh+2rem)]',
    },
    {
      side: 'top',
      layout: 'floating',
      className: 'inset-x-0 top-0 h-[calc(85dvh+1.5rem)] max-h-full sm:h-[calc(85dvh+2rem)]',
    },
  ],
  defaultVariants: {
    side: 'bottom',
    layout: 'default',
    size: 'md',
  },
});

// `drawer-popup` hooks into drawer.css for swipe/stack transforms; `::after` dims under nested drawers.
// `overflow-y-auto` makes the x axis `auto` too: `overscroll-x-none` stops Chrome's sideways trackpad bounce.
const drawerPopupVariants = cva(
  cn(
    'drawer-popup group/popup relative z-50 box-border flex [touch-action:auto] flex-col overflow-y-auto overscroll-x-none overscroll-y-contain will-change-transform outline-none',
    'text-foreground',
    dialogSurfaceStyle,
    'data-[swiping]:select-none',
    "after:pointer-events-none after:absolute after:inset-0 after:bg-transparent after:transition-[background-color] after:duration-[450ms] after:content-['']",
    'data-[nested-drawer-open]:after:bg-black/25',
  ),
  {
    variants: {
      side: {
        bottom: '',
        top: '',
        left: '',
        right: '',
      },
      variant: {
        default: '',
        floating: 'drawer-popup-floating pointer-events-auto rounded-lg',
      },
      size: {
        md: '',
        lg: '',
        xl: '',
      },
    },
    compoundVariants: [
      {
        side: 'bottom',
        variant: 'default',
        className: '-mb-12 h-[var(--drawer-height,auto)] max-h-[calc(85vh_+_3rem)] w-full rounded-t-xl pb-12',
      },
      {
        side: 'top',
        variant: 'default',
        className: '-mt-12 h-[var(--drawer-height,auto)] max-h-[calc(85vh_+_3rem)] w-full rounded-b-xl pt-12',
      },
      {
        side: 'left',
        variant: 'default',
        className: 'h-full max-w-[85vw] rounded-r-xl',
      },
      {
        side: 'right',
        variant: 'default',
        className: 'h-full max-w-[85vw] rounded-l-xl',
      },
      {
        side: ['left', 'right'],
        variant: 'floating',
        className:
          'h-[calc(100dvh-1.5rem)] max-w-[calc(100vw-1.5rem)] sm:h-[calc(100dvh-2rem)] sm:max-w-[calc(100vw-2rem)]',
      },
      {
        side: ['top', 'bottom'],
        variant: 'floating',
        className:
          'max-h-[calc(85dvh-1.5rem)] w-[calc(100vw-1.5rem)] sm:max-h-[calc(85dvh-2rem)] sm:w-[calc(100vw-2rem)]',
      },
      {
        side: ['left', 'right'],
        variant: 'default',
        size: 'md',
        className: 'w-[20rem]',
      },
      {
        side: ['left', 'right'],
        variant: 'floating',
        size: 'md',
        className: 'w-[32rem]',
      },
      {
        side: ['left', 'right'],
        size: 'lg',
        className: 'w-2xl',
      },
      {
        side: ['left', 'right'],
        size: 'xl',
        className: 'w-4xl',
      },
    ],
    defaultVariants: {
      side: 'bottom',
      variant: 'default',
      size: 'md',
    },
  },
);

type DrawerBackdropVariantsProps = VariantProps<typeof drawerBackdropVariants>;
type DrawerViewportClassVariantsProps = VariantProps<typeof drawerViewportVariants>;
type DrawerPopupVariantsProps = VariantProps<typeof drawerPopupVariants>;
export type DrawerVariant = NonNullable<DrawerPopupVariantsProps['variant']>;
type DrawerViewportLayout = NonNullable<DrawerViewportClassVariantsProps['layout']>;
type DrawerViewportVariantsProps = Pick<DrawerViewportClassVariantsProps, 'side' | 'size'> & {
  variant?: DrawerVariant;
};
export type DrawerOverlay = 'auto' | NonNullable<DrawerBackdropVariantsProps['overlay']>;

// `side` = anchor edge; Base UI's `swipeDirection` = dismissal gesture (bottom sheet swipes `down`).
const sideToSwipeDirection: Record<DrawerSide, 'up' | 'down' | 'left' | 'right'> = {
  top: 'up',
  bottom: 'down',
  left: 'left',
  right: 'right',
};

type DrawerContextValue = {
  side: DrawerSide;
  variant: DrawerVariant;
  size: DrawerSize;
  resolvedOverlay: NonNullable<DrawerBackdropVariantsProps['overlay']>;
};

const resolveDrawerOverlay = (
  overlay: DrawerOverlay,
  variant: DrawerVariant,
): NonNullable<DrawerBackdropVariantsProps['overlay']> => {
  if (overlay !== 'auto') {
    return overlay;
  }

  return variant === 'floating' ? 'none' : 'visible';
};

const DrawerContext = React.createContext<DrawerContextValue>({
  side: 'bottom',
  variant: 'default',
  size: 'md',
  resolvedOverlay: 'visible',
});

const useDrawerContext = () => React.useContext(DrawerContext);

const resolveDrawerViewportLayout = (
  variant: DrawerVariant,
  overlay: NonNullable<DrawerBackdropVariantsProps['overlay']>,
): DrawerViewportLayout => {
  if (variant !== 'floating') {
    return 'default';
  }

  return overlay === 'none' ? 'floating' : 'floatingOverlay';
};

export type DrawerProps<Payload = unknown> = Omit<DrawerPrimitive.Root.Props<Payload>, 'swipeDirection'> & {
  /** Edge the drawer is anchored to. Defaults to `bottom`. */
  side?: DrawerSide;
  /** Visual treatment for the drawer panel. Defaults to `default`. */
  variant?: DrawerVariant;
  /** Width of left/right drawers: `md` (20rem, or 32rem floating), `lg` (42rem) or `xl` (56rem). No effect on top/bottom drawers. Defaults to `md`. */
  size?: DrawerSize;
  /** Backdrop behavior. `auto` renders a visible backdrop for default drawers and no backdrop for floating drawers. */
  overlay?: DrawerOverlay;
};

function Drawer<Payload = unknown>({
  side = 'bottom',
  variant = 'default',
  size = 'md',
  overlay = 'auto',
  modal,
  disablePointerDismissal,
  children,
  ...props
}: DrawerProps<Payload>) {
  const resolvedOverlay = resolveDrawerOverlay(overlay, variant);
  const resolvedModal = modal ?? (resolvedOverlay === 'none' ? false : undefined);
  const resolvedDisablePointerDismissal = disablePointerDismissal ?? (resolvedOverlay === 'none' ? true : undefined);
  const contextValue = React.useMemo<DrawerContextValue>(
    () => ({ side, variant, size, resolvedOverlay }),
    [side, variant, size, resolvedOverlay],
  );

  return (
    <DrawerContext.Provider value={contextValue}>
      <DrawerPrimitive.Root
        swipeDirection={sideToSwipeDirection[side]}
        modal={resolvedModal}
        disablePointerDismissal={resolvedDisablePointerDismissal}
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

const DrawerPortal = DrawerPrimitive.Portal;
const DrawerProvider = DrawerPrimitive.Provider;
const DrawerIndent = DrawerPrimitive.Indent;
const DrawerIndentBackground = DrawerPrimitive.IndentBackground;
const DrawerSwipeArea = DrawerPrimitive.SwipeArea;
// Inner region where pointer drags select text / scroll instead of swiping the drawer closed.
const DrawerInteractive = DrawerPrimitive.Content;

type DrawerBackdropProps = Omit<DrawerPrimitive.Backdrop.Props, 'className'> & {
  className?: string;
} & DrawerBackdropVariantsProps;

// The `drawer-backdrop` class (drawer.css) fades the overlay with the swipe gesture.
const DrawerBackdrop = React.forwardRef<HTMLDivElement, DrawerBackdropProps>(
  ({ className, overlay, ...props }, ref) => {
    const { resolvedOverlay } = useDrawerContext();
    const resolvedBackdropOverlay = overlay ?? resolvedOverlay;

    return (
      <DrawerPrimitive.Backdrop
        ref={ref}
        data-slot="drawer-backdrop"
        data-overlay={resolvedBackdropOverlay}
        className={cn(drawerBackdropVariants({ overlay: resolvedBackdropOverlay }), className)}
        {...props}
      />
    );
  },
);
DrawerBackdrop.displayName = 'DrawerBackdrop';

type DrawerViewportProps = Omit<DrawerPrimitive.Viewport.Props, 'className'> & {
  className?: string;
} & DrawerViewportVariantsProps;

// Keep the viewport pointer-interactive: Base UI wires native drag-to-dismiss to it.
// Floating drawers without an overlay constrain the viewport so the page behind stays interactive.
// Floating drawers with an overlay keep a full-screen viewport so overlay-start drags stay native.
const DrawerViewport = React.forwardRef<HTMLDivElement, DrawerViewportProps>(
  ({ className, side, variant, size, ...props }, ref) => {
    const context = useDrawerContext();
    const resolvedSide = side ?? context.side;
    const resolvedVariant = variant ?? context.variant;
    const resolvedSize = size ?? context.size;
    const layout = resolveDrawerViewportLayout(resolvedVariant, context.resolvedOverlay);

    return (
      <DrawerPrimitive.Viewport
        ref={ref}
        data-slot="drawer-viewport"
        data-variant={resolvedVariant}
        className={cn(drawerViewportVariants({ side: resolvedSide, layout, size: resolvedSize }), className)}
        {...props}
      />
    );
  },
);
DrawerViewport.displayName = 'DrawerViewport';

type DrawerPopupProps = Omit<DrawerPrimitive.Popup.Props, 'className'> & {
  className?: string;
} & DrawerPopupVariantsProps;

const DrawerPopup = React.forwardRef<HTMLDivElement, DrawerPopupProps>(
  ({ className, side, variant, size, ...props }, ref) => {
    const context = useDrawerContext();
    const resolvedSide = side ?? context.side;
    const resolvedVariant = variant ?? context.variant;
    const resolvedSize = size ?? context.size;

    return (
      <DrawerPrimitive.Popup
        ref={ref}
        data-slot="drawer-popup"
        data-variant={resolvedVariant}
        data-size={resolvedSize}
        className={cn(
          drawerPopupVariants({ side: resolvedSide, variant: resolvedVariant, size: resolvedSize }),
          className,
        )}
        {...props}
      />
    );
  },
);
DrawerPopup.displayName = 'DrawerPopup';

// Inner-content fade while a nested drawer covers the parent. Off the popup itself so border/shadow stay crisp.
const nestedFadeClass = cn(
  'transition-opacity duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:duration-0',
  'group-data-[nested-drawer-open]/popup:opacity-0',
);

const DrawerHandleBar = () => (
  <div
    aria-hidden
    data-slot="drawer-handle"
    className={cn('mx-auto my-2 h-1 w-12 shrink-0 rounded-full bg-muted', nestedFadeClass)}
  />
);
DrawerHandleBar.displayName = 'DrawerHandleBar';

type DrawerFloatingSideHandleProps = {
  side: DrawerSide;
  variant: DrawerVariant;
};

const DrawerFloatingSideHandle = ({ side, variant }: DrawerFloatingSideHandleProps) => {
  if (variant !== 'floating' || (side !== 'left' && side !== 'right')) {
    return null;
  }

  return (
    <div
      aria-hidden
      data-slot="drawer-side-handle"
      className={cn(
        'absolute top-1/2 z-10 flex h-20 w-5 -translate-y-1/2 cursor-ew-resize touch-none items-center justify-center select-none lg:hidden',
        side === 'right' ? '-left-2' : '-right-2',
      )}
    >
      <div className="h-10 w-1 rounded-full bg-border-strong" />
    </div>
  );
};
DrawerFloatingSideHandle.displayName = 'DrawerFloatingSideHandle';

type DrawerContentProps = Omit<DrawerPrimitive.Popup.Props, 'className' | 'children'> & {
  className?: string;
  children?: React.ReactNode;
  /** Shows the built-in top-right close button. Defaults to `true`. */
  showCloseButton?: boolean;
  /**
   * Keeps the last row of a bottom sheet clear of the phone's home indicator: the bottom inset becomes the
   * safe-area inset, at least 12px. For content that runs to the bottom edge, like a list of options.
   */
  safeArea?: boolean;
} & Pick<DrawerPopupVariantsProps, 'variant' | 'size'>;

// Opinionated bundle: Portal + Backdrop + Viewport + Popup, with handle on top/bottom sheets.
// Drop to the primitives for non-modal pages, custom portal targets, or chrome outside the popup.
const DrawerContent = React.forwardRef<HTMLDivElement, DrawerContentProps>(
  ({ className, children, variant, size, showCloseButton = true, safeArea = false, ...props }, ref) => {
    const { side, variant: contextVariant, size: contextSize, resolvedOverlay } = useDrawerContext();
    const resolvedVariant = variant ?? contextVariant;
    const resolvedSize = size ?? contextSize;
    const showHandle = side === 'top' || side === 'bottom';
    // The default bottom sheet pads its 3rem swipe bleed below the screen edge; this swaps that padding for
    // the safe-area inset and fills the bleed with an element instead.
    const clearsHomeIndicator = safeArea && side === 'bottom' && resolvedVariant === 'default';

    return (
      <DrawerPortal>
        {resolvedOverlay !== 'none' && <DrawerBackdrop />}
        <DrawerViewport variant={resolvedVariant} size={resolvedSize}>
          <DrawerPopup
            ref={ref}
            variant={resolvedVariant}
            size={resolvedSize}
            className={cn(clearsHomeIndicator && 'pb-[max(0.75rem,env(safe-area-inset-bottom))]', className)}
            {...props}
          >
            {showHandle && side === 'bottom' && <DrawerHandleBar />}
            <DrawerFloatingSideHandle side={side} variant={resolvedVariant} />
            <div
              data-slot="drawer-content"
              className={cn(
                'relative flex min-h-0 flex-1 flex-col',
                '[&>form]:flex [&>form]:min-h-0 [&>form]:flex-1 [&>form]:flex-col [&>form]:gap-0',
                nestedFadeClass,
              )}
            >
              {showCloseButton && <DrawerCloseButton className="absolute top-3 right-3 z-10" />}
              {children}
            </div>
            {clearsHomeIndicator && <div aria-hidden data-slot="drawer-bleed" className="h-12 shrink-0" />}
            {showHandle && side === 'top' && <DrawerHandleBar />}
          </DrawerPopup>
        </DrawerViewport>
      </DrawerPortal>
    );
  },
);
DrawerContent.displayName = 'DrawerContent';

/** The drawer's X. Goes at the right end of a hand-built `DrawerHeader`; `DrawerContent` already renders one. */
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
  DrawerPortal,
  DrawerBackdrop,
  DrawerViewport,
  DrawerPopup,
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

export type {
  DrawerTriggerProps,
  DrawerCloseProps,
  DrawerBackdropProps,
  DrawerViewportProps,
  DrawerPopupProps,
  DrawerContentProps,
  DrawerTitleProps,
  DrawerDescriptionProps,
};
