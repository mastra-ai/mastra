import { useState } from 'react';
import type { ReactNode } from 'react';

import type { SpanRecord, SpanTab } from '../../types';
import type { TraceNavigation } from '../trace-navigation';
import { TraceNavigationScope } from '../trace-navigation-scope';
import { TracesErrorContent } from '../traces-error-content';
import { collectSpanTabs } from './collect-span-tabs';
import { SpanDataPanelContext } from './span-data-panel-context';
import type { PayloadView } from './span-data-panel-context';
import { getSpanTitle } from './span-data-panel-title';
import { SPAN_TAB_LABELS } from './span-tab-labels';
import { DataPanel } from '@/ds/components/DataPanel';
import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';
import { Tab, TabList, Tabs } from '@/ds/components/Tabs';
import { Icon } from '@/ds/icons/Icon';
import { cn } from '@/lib/utils';

// Mirrors `DataPanel.Content` without requiring the Drawer root (this panel also renders standalone).
// Sections bleed their hairlines through this padding, so the two must match.
const BODY_CLASS = 'min-h-0 flex-1 overflow-y-auto p-3';

export interface SpanDataPanelProps {
  traceId: string;
  spanId: string;
  /** Full span record (`getSpan`); the panel never fetches it. Without it, `fallback` stands in for the tabs. */
  span?: SpanRecord;
  /**
   * Stands in for the tabs while the panel has no record: `<SpanDataPanelSkeleton />` while the host loads
   * it, `<SpanDataPanelError />` when it failed. Defaults to "Span not found.". The header stays, and so do
   * the open tab and the Preview/JSON choice for when the record arrives.
   */
  fallback?: ReactNode;
  /** Controls the open tab; the panel keeps its own when omitted. An asked tab that is not offered opens the first one. */
  activeTab?: SpanTab;
  onTabChange?: (tab: SpanTab) => void;
  /** Extra classes for the panel root (e.g. flattening the card when nested in another panel). */
  className?: string;
  /** Typically a `SpanDataPanel.Header`; it stays while the record loads or when it is missing. */
  header?: ReactNode;
  /** The tabs, each a `SpanDataPanel.Tab` (e.g. `<SpanDataPanel.Tab value="details"><SpanDataPanel.Details /></SpanDataPanel.Tab>`). */
  children?: ReactNode;
  /**
   * Where the span opens things (its tools, the agents and workflows it delegated to, workspaces, Knowledge
   * pages): the host's callbacks; text without them. Defaults to the navigation of the root around it.
   */
  navigation?: TraceNavigation;
}

/**
 * One span: its header, then the tabs the host put inside it, in their order. The body is flat: the tab
 * says what it holds, so the payload isn't wrapped in a titled card again. The open tab and the Preview/JSON choice are kept when another span is selected, so stepping
 * through spans compares like for like.
 */
export function SpanDataPanelRoot({
  traceId,
  spanId,
  span,
  fallback = <SpanDataPanelNotFound />,
  activeTab,
  onTabChange,
  className,
  header,
  children,
  navigation,
}: SpanDataPanelProps) {
  const [ownTab, setOwnTab] = useState<SpanTab>('details');
  const [view, setView] = useState<PayloadView>('rich');

  const tabs = collectSpanTabs(children);
  const requested = activeTab ?? ownTab;
  const tab = tabs.find(item => item.props.value === requested) ?? tabs[0];
  const changeTab = (next: SpanTab) => {
    setOwnTab(next);
    onTabChange?.(next);
  };

  return (
    <SpanDataPanelContext.Provider value={{ traceId, spanId, span, view, setView }}>
      <TraceNavigationScope navigation={navigation}>
        <section
          aria-label={span ? getSpanTitle(span) : 'Span'}
          data-slot="span-data-panel"
          className={cn('flex min-h-0 flex-1 flex-col overflow-hidden', className)}
        >
          {header}
          {!span
            ? fallback
            : tab && (
                <>
                  <Tabs<SpanTab> defaultTab={tab.props.value} value={tab.props.value} onValueChange={changeTab}>
                    <DataPanel.Header className="flex-nowrap border-b border-surface-rim">
                      <div className="min-w-0 flex-1">
                        <TabList variant="pill-ghost" size="sm">
                          {tabs.map(item => (
                            <Tab
                              key={item.props.value}
                              value={item.props.value}
                              // A failed span flags the tab that explains the failure.
                              attention={item.props.value === 'output' && span.error != null}
                            >
                              <Icon size="xs">{SPAN_TAB_LABELS[item.props.value].icon}</Icon>
                              <span>{SPAN_TAB_LABELS[item.props.value].name}</span>
                              {item.props.count != null && <> ({item.props.count})</>}
                            </Tab>
                          ))}
                        </TabList>
                      </div>
                    </DataPanel.Header>
                  </Tabs>
                  <div role="tabpanel" aria-label={SPAN_TAB_LABELS[tab.props.value].name} className={BODY_CLASS}>
                    {tab}
                  </div>
                </>
              )}
        </section>
      </TraceNavigationScope>
    </SpanDataPanelContext.Provider>
  );
}

/** The root's default `fallback`: the host has no record of the span. */
export function SpanDataPanelNotFound() {
  return <DataPanel.NoData>Span not found.</DataPanel.NoData>;
}

const SKELETON_TAB_WIDTHS = ['w-20', 'w-16', 'w-18'] as const;

/**
 * Stands in for the tabs while the host loads the span record: pass it as the root's `fallback`. A tab bar and
 * field lines where the record's tabs and their payload will be.
 */
export function SpanDataPanelSkeleton() {
  return (
    <div role="status" aria-label="Loading span details" className="flex min-h-0 flex-1 flex-col">
      <DataPanel.Header className="flex-nowrap gap-1 border-b border-surface-rim">
        {SKELETON_TAB_WIDTHS.map(width => (
          <Skeleton key={width} aria-hidden className={cn('h-7 rounded-md', width)} />
        ))}
      </DataPanel.Header>
      <div aria-hidden className={cn(BODY_CLASS, 'grid content-start gap-3')}>
        {Array.from({ length: 4 }, (_, index) => (
          <div key={index} className="grid gap-1">
            <SkeletonText line="text-caption" className="h-3 w-20" />
            <SkeletonText className="w-2/3" />
          </div>
        ))}
      </div>
    </div>
  );
}

export interface SpanDataPanelErrorProps {
  /** The error the host's span request failed with. */
  error: unknown;
  /** Shown when the session expired (a 401), with the host's way to log in again, e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
}

/** Stands in for the tabs when the span record failed to load: pass it as the root's `fallback`. */
export function SpanDataPanelError({ error, sessionExpired }: SpanDataPanelErrorProps) {
  return (
    <div className="flex min-h-32 items-center justify-center p-4">
      <TracesErrorContent
        error={error}
        resource="span"
        errorTitle="Failed to load span"
        sessionExpired={sessionExpired}
      />
    </div>
  );
}
