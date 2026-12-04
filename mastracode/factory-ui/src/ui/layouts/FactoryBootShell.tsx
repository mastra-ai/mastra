import { AppShellSkeleton } from '@mastra/playground-ui/new/layout/app-shell';
import { SIDEBAR_WIDTHS, Sidebar } from '@mastra/playground-ui/components/Sidebar';
import { SkeletonText } from '@mastra/playground-ui/components/Skeleton';
import { Factory as FactoryIcon } from 'lucide-react';
import type { ReactNode } from 'react';

import { MobileHeaderFrame } from './MobileHeader';

/** The sidebar's saved state, shared with `AppLayout`, so a collapsed sidebar boots collapsed. */
export const SIDEBAR_STORAGE_KEY = 'mastracode-web';

/**
 * Factory's shell while the app boots (sign-in, factories): `AppLayout`'s frame from the first frame, with the nav
 * that never depends on data drawn for real (search, the sidebar toggle, the Boards heading) and skeleton rows only
 * where data goes (the factory's name, its boards, the signed-in account). `children` is the content area's loading
 * state, when the route's is known; otherwise the card stays empty.
 */
export function FactoryBootShell({ label = 'Loading Factory', children }: { label?: string; children?: ReactNode }) {
  return (
    <div className="bg-sidebar flex h-dvh flex-col">
      <div className="min-h-0 flex-1">
        <AppShellSkeleton
          label={label}
          sidebar={{ storageKey: SIDEBAR_STORAGE_KEY, collapsedWidth: 0, collapseBelow: SIDEBAR_WIDTHS.min }}
          mobileHeader={<MobileHeaderFrame />}
          header={
            <Sidebar.CommandHeader>
              <div className="h-control-sm text-label [&>svg]:size-icon-sm flex min-w-0 items-center gap-1 [&>svg]:shrink-0">
                <FactoryIcon aria-hidden />
                <SkeletonText line="text-caption" className="h-3 w-24" />
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-0.5">
                <Sidebar.SearchTrigger disabled />
                <Sidebar.Trigger />
              </div>
            </Sidebar.CommandHeader>
          }
          nav={
            <div className="flex flex-col gap-1">
              <Sidebar.NavHeader className="mt-0">Boards</Sidebar.NavHeader>
              <Sidebar.NavSkeleton label={label} rows={2} />
            </div>
          }
          footer={<Sidebar.NavSkeleton label="Checking sign-in" rows={1} />}
        >
          {children}
        </AppShellSkeleton>
      </div>
    </div>
  );
}
