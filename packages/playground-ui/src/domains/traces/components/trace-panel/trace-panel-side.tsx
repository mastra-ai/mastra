import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { TraceMessagesError } from '../trace-messages-error';
import type { TraceMessagesErrorProps } from '../trace-messages-error';
import { TraceMessagesSkeleton } from '../trace-messages-skeleton';
import { TraceThreadItemView } from '../trace-thread-item-view';
import type { TraceThreadItemViewProps } from '../trace-thread-item-view';
import { collectSideViews } from './collect-side-views';
import { SIDE_VIEW_LABELS } from './side-view-labels';
import { useTracePanel } from './trace-panel-context';
import type { TraceSideView } from './trace-panel-context';
import { TracePanelSideContext, useTracePanelSide } from './trace-panel-side-context';
import { Button } from '@/ds/components/Button';
import { DataPanel } from '@/ds/components/DataPanel';
import { Skeleton } from '@/ds/components/Skeleton';
import { Tab, TabList, Tabs } from '@/ds/components/Tabs';
import { IconChatBubbles } from '@/ds/icons/central/IconChatBubbles';
import { Icon } from '@/ds/icons/Icon';
import { cn } from '@/utils/cn';

export interface TracePanelSideProps {
  /** The views, each a `TracePanel.SideView` (e.g. `<TracePanel.SideView value="messages"><TracePanel.Messages … /></TracePanel.SideView>`). */
  children?: ReactNode;
  /** At the end of the tab row, e.g. `TracePanel.OpenFullThreadButton`. */
  actions?: ReactNode;
  /** The view shown until the reader or the root picks another; defaults to the first one offered. */
  defaultView?: TraceSideView;
}

/**
 * The column next to the spans, one view at a time: one tab per view the host put inside it, in its order.
 * A view picked for another trace, or by the root (Scores once a scorer started), falls back to the first
 * one offered when this trace has no such view.
 */
export function TracePanelSide({ children, actions, defaultView }: TracePanelSideProps) {
  const { sideView, setSideView } = useTracePanel();
  // Mirrors the column's `@max-[501px]` container query: the layout collapses in CSS, but tooltips
  // render in a portal outside the container, so they need the width in JS.
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    if (!element || !('ResizeObserver' in globalThis)) return;
    const observer = new ResizeObserver(() => setCompact(element.clientWidth <= 500));
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);

  const views = collectSideViews(children);
  const chosen = sideView ?? defaultView;
  const active = views.find(view => view.props.value === chosen) ?? views[0];

  return (
    <TracePanelSideContext.Provider value={{ compact }}>
      <div
        ref={setElement}
        data-trace-side-column
        className="@container flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      >
        <Tabs<string>
          defaultTab={active?.props.value ?? ''}
          value={active?.props.value ?? ''}
          onValueChange={setSideView}
        >
          {/* `flex-nowrap` + a shrinkable tab column: the tab list's scroll wrapper is full-width,
                so in a wrapping row it would push the actions onto a second line. */}
          <DataPanel.Header className="flex-nowrap border-b border-surface-rim">
            <div className="min-w-0 flex-1">
              <TabList variant="pill-ghost" size="sm">
                {views.map(view => {
                  const { label, icon } = SIDE_VIEW_LABELS[view.props.value];
                  return (
                    <Tab key={view.props.value} value={view.props.value} tooltip={compact ? label : undefined}>
                      <Icon size="xs">{icon}</Icon>
                      <span className="@max-[501px]:sr-only">
                        {label}
                        {view.props.count != null && <> ({view.props.count})</>}
                      </span>
                    </Tab>
                  );
                })}
              </TabList>
            </div>
            {actions && <div className="flex shrink-0 items-center whitespace-nowrap">{actions}</div>}
          </DataPanel.Header>
        </Tabs>
        {active && (
          <DataPanel.Content className={SIDE_VIEW_LABELS[active.props.value].flush ? 'p-0' : undefined}>
            {active}
          </DataPanel.Content>
        )}
      </div>
    </TracePanelSideContext.Provider>
  );
}

/**
 * The side column while the host loads the trace: whether a view exists can depend on the spans, so the
 * host holds the column with this until they arrive, instead of letting the first tab flicker.
 */
export function TracePanelSideSkeleton() {
  return (
    <div data-trace-side-column className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <DataPanel.Header className="border-b border-surface-rim">
        <div role="status" aria-label="Loading trace views" className="flex h-control-sm items-center gap-2">
          <Skeleton className="h-5 w-24 rounded-full" />
          <Skeleton className="h-5 w-20 rounded-full" />
        </div>
      </DataPanel.Header>
    </div>
  );
}

export type TracePanelMessagesProps = TraceThreadItemViewProps;

/** The Messages view: the trace as the agent turn it recorded, rebuilt from the full spans it is given (`getTrace`). */
export function TracePanelMessages({ className, ...props }: TracePanelMessagesProps) {
  return (
    <div data-testid="messages-panel" className={cn('flex h-full min-h-0 flex-col', className)}>
      <TraceThreadItemView {...props} />
    </div>
  );
}

/** The Messages view while the host loads the trace's spans: render it in the side column's `messages` slot. */
export function TracePanelMessagesSkeleton() {
  return (
    <div data-testid="messages-panel" className="flex h-full min-h-0 flex-col">
      <TraceMessagesSkeleton />
    </div>
  );
}

export type TracePanelMessagesErrorProps = TraceMessagesErrorProps;

/** The Messages view when the trace's spans failed to load. */
export function TracePanelMessagesError(props: TracePanelMessagesErrorProps) {
  return (
    <div data-testid="messages-panel" className="flex h-full min-h-0 flex-col">
      <TraceMessagesError {...props} />
    </div>
  );
}

export interface TracePanelOpenFullThreadButtonProps {
  /** Opens the trace's whole thread; the host renders it (e.g. in a stacked `TraceThreadPanel`). */
  onClick: () => void;
}

/** "Open full thread", collapsing to a round icon button when the side column is narrow. */
export function TracePanelOpenFullThreadButton({ onClick }: TracePanelOpenFullThreadButtonProps) {
  const { compact } = useTracePanelSide();
  return (
    <Button
      tooltip={compact ? 'Open full thread' : undefined}
      icon={<IconChatBubbles />}
      variant="ghost"
      size="sm"
      // At a side column of 500px or less, collapse to a round icon button; the label stays for screen readers.
      className="@max-[501px]:w-control-sm @max-[501px]:rounded-full @max-[501px]:px-0 @max-[501px]:[&>[data-slot=button-icon]]:ml-0"
      onClick={onClick}
    >
      <span className="@max-[501px]:sr-only">Open full thread</span>
    </Button>
  );
}
