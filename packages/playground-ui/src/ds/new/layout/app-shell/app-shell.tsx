import type { ComponentPropsWithRef, ReactNode } from 'react';

import { cn } from '@/lib/utils';

import './app-shell.css';

export interface AppShellProps extends Omit<ComponentPropsWithRef<'div'>, 'children'> {
  children: ReactNode;
  /**
   * Full-width rows above the sidebar and the page, such as an install prompt or a server problem.
   * The mobile sidebar opens below them. While it is open they can't be reached, so they fade.
   */
  banner?: ReactNode;
  mobileHeader?: ReactNode;
  sidebar?: ReactNode;
  edgeToEdge?: boolean;
}

export function AppShell({
  banner,
  children,
  className,
  edgeToEdge,
  mobileHeader,
  ref,
  sidebar,
  ...props
}: AppShellProps) {
  const animatesEdgeToEdge = edgeToEdge !== undefined;

  return (
    <div
      ref={ref}
      data-slot="app-shell"
      // The shell is the app's top edge: under `viewport-fit=cover` it clears the notch once, for whichever row is first.
      className={cn('flex h-full min-h-0 flex-col pt-[env(safe-area-inset-top)]', className)}
      {...props}
    >
      {banner && (
        <div data-slot="app-shell-banner" data-sidebar-reveal-layer="banner" className="shrink-0">
          {banner}
        </div>
      )}
      <div
        data-slot="app-shell-frame"
        // The mobile sidebar's panel and scrim fill the frame, so they open below the banner.
        data-sidebar-reveal-container=""
        className={cn(
          'relative min-h-0 flex-1',
          sidebar && 'lg:grid lg:grid-cols-[auto_minmax(0,1fr)] lg:grid-rows-[1fr]',
        )}
      >
        {sidebar}
        <div
          data-slot="app-shell-content"
          className="flex h-full min-h-0 min-w-0 flex-col"
          data-sidebar-reveal-layer="page"
        >
          {mobileHeader}
          <div
            data-slot="app-shell-body"
            className={cn(
              'flex min-h-0 flex-1 flex-col',
              animatesEdgeToEdge &&
                'transition-[padding] duration-(--resize-dur) ease-(--resize-ease) motion-reduce:transition-none!',
              animatesEdgeToEdge && 'in-data-[sidebar-gesture=active]:transition-none!',
              // Below lg the sidebar is a drawer and the content runs edge to edge under the mobile header.
              // From lg it's inset on every side; with a sidebar column the sidebar's own padding provides the left gap.
              // Longhands only: consumer CSS that also emits a padding shorthand can't override the lg inset.
              !edgeToEdge && 'lg:py-2 lg:pr-2',
              !edgeToEdge && (sidebar ? 'lg:pl-0' : 'lg:pl-2'),
            )}
          >
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}
