import { useState } from 'react';
import type { ReactNode } from 'react';
import { useSavedViewsSettings } from '../saved-views/saved-views-settings';
import { ObservabilityHeaderSlotContext } from './observability-header-slot';
import { PageLayout } from '@/ds/components/PageLayout';

export type ObservabilityPageLayoutProps = {
  /** The host's breadcrumbs (see `observabilityViewCrumbLabel` for the crumb naming the current view). */
  breadcrumbs: ReactNode;
  /**
   * Pinned under the breadcrumbs: a `TracesSpansSwitch` over the views the host offers,
   * `TracesSpansSwitchSkeleton` while it resolves them (so the page does not move when the switch
   * lands), or nothing when there is a single view.
   */
  viewSwitch?: ReactNode;
  children: ReactNode;
};

/**
 * The header shared by the traces, spans and threads pages: breadcrumbs plus the view switch pinned
 * under them. Router-agnostic and data-agnostic: the host passes its breadcrumbs, its switch and its
 * page body. Saved views rendered in the body portal into the end of the switch row.
 */
export function ObservabilityPageLayout({ breadcrumbs, viewSwitch, children }: ObservabilityPageLayoutProps) {
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null);
  // Saved views portal into the end of this row, so it exists whenever the host turns them on.
  const savedViews = useSavedViewsSettings();

  return (
    <PageLayout
      variant="page"
      breadcrumbs={breadcrumbs}
      actionRow={
        (viewSwitch || savedViews) && (
          // Wraps on narrow screens so the saved-views picker drops to its own line instead of shrinking.
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
            {viewSwitch}
            <div ref={setHeaderSlot} className="flex min-w-0 grow justify-end" />
          </div>
        )
      }
    >
      <ObservabilityHeaderSlotContext.Provider value={headerSlot ?? undefined}>
        {children}
      </ObservabilityHeaderSlotContext.Provider>
    </PageLayout>
  );
}
