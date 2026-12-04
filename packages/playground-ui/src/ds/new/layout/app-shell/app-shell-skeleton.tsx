import type { ReactNode } from 'react';

import { AppShell } from './app-shell';
import { MainCard } from './main-card';
import { Sidebar } from '@/ds/components/Sidebar';
import type { SidebarProviderProps } from '@/ds/components/Sidebar';

export interface AppShellSkeletonProps {
  /** The sidebar's header, drawn for real (brand, search, toggle); skeletons only where data goes. */
  header: ReactNode;
  /** The nav: its static parts for real, skeleton rows where items come from data. Defaults to 8 skeleton rows. */
  nav?: ReactNode;
  /** The footer (account, settings). Defaults to one skeleton row. */
  footer?: ReactNode;
  mobileHeader?: ReactNode;
  /** The app's own `Sidebar.Provider` settings, so a collapsed sidebar boots collapsed. */
  sidebar?: Omit<SidebarProviderProps, 'children'>;
  /** Announced while the app boots. */
  label?: string;
  /** The content area's loading state, when the app knows it; otherwise the card stays empty. */
  children?: ReactNode;
}

/**
 * The app shell while the app boots (session, config, permissions): the app's real frame, header and static nav from
 * the first frame, with skeleton rows only where data goes. Apps render it instead of a full-screen loader, so the
 * shell is there at once and never goes away.
 */
export function AppShellSkeleton({
  header,
  nav,
  footer,
  mobileHeader,
  sidebar,
  label = 'Loading',
  children,
}: AppShellSkeletonProps) {
  return (
    <Sidebar.Provider {...sidebar}>
      <AppShell
        mobileHeader={mobileHeader}
        sidebar={
          <Sidebar aria-label="Sidebar" aria-busy className="h-full">
            {header}
            <Sidebar.Nav>{nav ?? <Sidebar.NavSkeleton label={label} rows={8} />}</Sidebar.Nav>
            <Sidebar.Footer>{footer ?? <Sidebar.NavSkeleton label={label} rows={1} />}</Sidebar.Footer>
          </Sidebar>
        }
      >
        <MainCard className="flex flex-col">{children}</MainCard>
      </AppShell>
    </Sidebar.Provider>
  );
}
