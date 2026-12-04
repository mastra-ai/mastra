import { Sidebar, useSidebar } from '@/ds/components/Sidebar';

/** Reopens the collapsed sidebar on desktop. */
export function ChatHeaderSidebarTrigger() {
  const { isMobile, desktopState } = useSidebar();
  if (!isMobile && desktopState === 'collapsed') return <Sidebar.Trigger className="shrink-0" />;
  return null;
}
