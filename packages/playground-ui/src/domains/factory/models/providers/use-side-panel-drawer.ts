import type { DrawerProps } from '@/ds/components/Drawer';
import { useIsMobile } from '@/hooks/use-is-mobile';

/** A side panel on a wide screen, a bottom sheet on a phone. */
export function useSidePanelDrawer(): Required<Pick<DrawerProps, 'side'>> {
  const isMobile = useIsMobile();
  return { side: isMobile ? 'bottom' : 'right' };
}
