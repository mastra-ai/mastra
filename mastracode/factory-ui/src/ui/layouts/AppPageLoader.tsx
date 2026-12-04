import { PageLayout } from '@mastra/playground-ui/components/PageLayout';

import { useSidebarHeaderSlots } from '../domains/chat/components/useSidebarHeaderSlots';
import { PageLoader } from './PageSuspense';

/**
 * A page inside `AppLayout` while its code loads: the page header, so the sidebar trigger stays reachable, over an
 * empty body. The page draws its own skeletons once its code arrives.
 */
export function AppPageLoader() {
  const slots = useSidebarHeaderSlots();
  return (
    <PageLayout variant="page" {...slots}>
      <PageLoader />
    </PageLayout>
  );
}
