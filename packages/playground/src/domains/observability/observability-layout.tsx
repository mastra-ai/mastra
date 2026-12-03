import { ObservabilityPageLayout } from '@mastra/playground-ui/domains/observability/components/observability-page-layout';
import { useObservabilityViews } from '@mastra/playground-ui/domains/observability/hooks/use-observability-views';
import { observabilityViewCrumbLabel } from '@mastra/playground-ui/domains/observability/observability-crumbs';
import {
  TracesSpansSwitch,
  TracesSpansSwitchSkeleton,
} from '@mastra/playground-ui/domains/traces/components/traces-spans-switch';
import type { ObservabilityView } from '@mastra/playground-ui/domains/traces/components/traces-spans-switch';
import type { ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { navCrumb } from '@/domains/navigation/crumbs';
import { STUDIO_TRACES_FEATURES } from '@/pages/traces/features';

const tracesCrumb = navCrumb('/traces');

function viewFromPathname(pathname: string): ObservabilityView {
  if (pathname.startsWith('/spans')) return 'spans';
  if (pathname.startsWith('/threads')) return 'threads';
  return 'traces';
}

/** The header shared by /traces, /spans and /threads, so switching views keeps it mounted. */
export function ObservabilityLayout({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const current = viewFromPathname(pathname);
  // The store's capabilities decide which views Studio offers.
  const views = useObservabilityViews({ current, features: STUDIO_TRACES_FEATURES });
  const label = observabilityViewCrumbLabel({ current, isLoading: views.isLoading, showSwitch: views.showSwitch });

  return (
    <ObservabilityPageLayout
      breadcrumbs={<PageBreadcrumbs crumbs={label ? [tracesCrumb, { id: current, label }] : [tracesCrumb]} />}
      viewSwitch={
        views.isLoading ? (
          <TracesSpansSwitchSkeleton />
        ) : (
          views.showSwitch && (
            <TracesSpansSwitch current={current} views={views.views} onViewChange={view => navigate(`/${view}`)} />
          )
        )
      }
    >
      {children}
    </ObservabilityPageLayout>
  );
}
