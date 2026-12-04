import type { ReactNode } from 'react';

import { AppShell } from './app-shell';
import { MainCard } from './main-card';
import { Sidebar } from '@/ds/components/Sidebar';

export interface AppShellSkeletonProps {
  /** The app's real brand row (`Sidebar.Brand`), shown from the first frame. */
  brand: ReactNode;
  /** The brand mark for the collapsed rail. */
  collapsedLogo?: ReactNode;
  /** Announced while the app boots. */
  label?: string;
  /** Nav rows to hold, about as many as the app's nav shows. */
  navRows?: number;
  /** Footer rows to hold (settings, account). */
  footerRows?: number;
  /** The content area's loading state, when the app knows it; otherwise the card stays empty. */
  children?: ReactNode;
}

/**
 * The app shell while the app boots (session, config, permissions): the real frame and brand, with the nav as skeleton
 * rows. Apps render it instead of a full-screen loader, so the shell is there from the first frame and never goes away;
 * only the parts that need data are skeletons.
 */
export function AppShellSkeleton({
  brand,
  collapsedLogo,
  label = 'Loading',
  navRows = 8,
  footerRows = 2,
  children,
}: AppShellSkeletonProps) {
  return (
    <Sidebar.Provider>
      <AppShell
        sidebar={
          <Sidebar aria-label="Sidebar">
            <Sidebar.Header collapsedLogo={collapsedLogo}>{brand}</Sidebar.Header>
            <Sidebar.Nav>
              <Sidebar.NavSkeleton label={label} rows={navRows} />
            </Sidebar.Nav>
            <Sidebar.Footer>
              <Sidebar.NavSkeleton label={label} rows={footerRows} />
            </Sidebar.Footer>
          </Sidebar>
        }
      >
        <MainCard>{children}</MainCard>
      </AppShell>
    </Sidebar.Provider>
  );
}
