import type { ReactNode } from 'react';
import { ChatHeaderSidebarTrigger } from './chat-header-sidebar-trigger';
import type { PageLayoutPageProps } from '@/ds/components/PageLayout';

import { useSidebar } from '@/ds/components/Sidebar';

/**
 * Page header slots for while the desktop sidebar is collapsed: the sidebar trigger goes in front of the breadcrumbs.
 * On mobile the app's header holds the trigger.
 */
export function useSidebarHeaderSlots({
  breadcrumbs,
  triggerClassName,
}: { breadcrumbs?: ReactNode; triggerClassName?: string } = {}): Pick<PageLayoutPageProps, 'breadcrumbs'> {
  const { isMobile, desktopState } = useSidebar();
  const showTrigger = !isMobile && desktopState === 'collapsed';

  return {
    breadcrumbs:
      showTrigger || breadcrumbs ? (
        <>
          {showTrigger && <ChatHeaderSidebarTrigger className={triggerClassName} />}
          {breadcrumbs}
        </>
      ) : undefined,
  };
}
