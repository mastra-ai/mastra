import { useState } from 'react';
import type { ReactNode } from 'react';

import type { TraceSearchResult } from '../../../hooks/use-trace-search';
import type { TraceUsageSummary } from '../../../trace-list-columns';
import type { TraceNavigation } from '../../trace-navigation';
import { TracePanel, useTracePanelSide } from '../../trace-panel';
import type { TracePanelSpan, TraceSideView, TraceSpanView } from '../../trace-panel';
import type { TraceStreamingTimings } from '../../trace-span-timeline';
import { getTraceRootSpan } from '../../trace-thread-context';
import { FixtureTraceSlot } from './fixture-trace-slot';
import { useFixtureTrace } from './use-fixture-trace';
import type { DataPanelDrawerProps } from '@/ds/components/DataPanel';

/** Where a host shows the trace: as a list's side drawer, or as a trace page. */
export type FullTracePanelPlacement = 'traces-list' | 'trace-page';

export interface FullTracePanelProps {
  traceId?: string;
  /** The trace's spans, as the host's data hook (`useFixtureTrace`) hands them over. */
  spans: TracePanelSpan[] | undefined;
  onDownloadTrace?: (traceId: string) => Promise<unknown>;
  searchQuery?: string;
  onSearchQueryChange?: (query: string) => void;
  searchResult?: TraceSearchResult<TracePanelSpan>;
  onClose: () => void;
  onSpanSelect?: (spanId: string | undefined) => void;
  onEvaluateTrace?: () => void;
  onSaveAsDatasetItem?: (args: { traceId: string; rootSpanId: string | undefined }) => void;
  initialSpanId?: string | null;
  onPrevious?: () => void;
  onNext?: () => void;
  size?: DataPanelDrawerProps['size'];
  depth?: DataPanelDrawerProps['depth'];
  headerSlot?: ReactNode;
  headerActionsSlot?: ReactNode;
  title?: string;
  placement: FullTracePanelPlacement;
  /** Where the host opens the entity and the trace page. */
  navigation?: TraceNavigation;
  usage?: TraceUsageSummary;
  rootStreamingTimings?: Omit<TraceStreamingTimings, 'startedAt'>;
  anchorSpanId?: string;
  entityType?: string | null;
  showUnavailableFeaturesMsg?: boolean;
  scoresTabSlot?: (args: { traceId: string; rootSpanId: string | undefined }) => ReactNode;
  scoresTabBadge?: ReactNode;
  feedbackTabSlot?: (args: { traceId: string }) => ReactNode;
  feedbackTabBadge?: ReactNode;
  featuredSpanIds?: string[];
  messagesPanelSlot?: ReactNode;
  sideHeaderActions?: (options: { compact: boolean }) => ReactNode;
  spanView?: TraceSpanView;
  onSpanViewChange?: (view: TraceSpanView) => void;
  sideView?: TraceSideView;
  onSideViewChange?: (view: TraceSideView) => void;
  spanPanelSlot?: ReactNode;
}

/**
 * A host composing every part of `TracePanel`: the specs of the parts run through it, the way a real host
 * fills the slots. Like a real host, it gets the trace from its data hook (`useFixtureTrace`) and picks the
 * skeletons itself while the trace is in flight.
 */
export function FullTracePanel({
  traceId,
  spans: givenSpans,
  onDownloadTrace,
  searchQuery,
  onSearchQueryChange,
  searchResult,
  onClose,
  onSpanSelect,
  onEvaluateTrace,
  onSaveAsDatasetItem,
  initialSpanId,
  onPrevious,
  onNext,
  size,
  depth,
  headerSlot,
  headerActionsSlot,
  title,
  placement,
  navigation,
  usage,
  rootStreamingTimings,
  anchorSpanId,
  entityType,
  showUnavailableFeaturesMsg = true,
  scoresTabSlot,
  scoresTabBadge,
  feedbackTabSlot,
  feedbackTabBadge,
  featuredSpanIds,
  messagesPanelSlot,
  sideHeaderActions,
  sideView: controlledSideView,
  onSideViewChange,
  spanView,
  onSpanViewChange,
  spanPanelSlot,
}: FullTracePanelProps) {
  const { spans } = useFixtureTrace(givenSpans);
  const isOnTracePage = placement === 'trace-page';
  const [ownSideView, setOwnSideView] = useState<string>();
  const rootSpanId = getTraceRootSpan(spans, anchorSpanId)?.spanId;
  const showUnavailableNotice =
    !isOnTracePage && !onEvaluateTrace && !onSaveAsDatasetItem && showUnavailableFeaturesMsg;
  const download = onDownloadTrace && <TracePanel.DownloadButton onDownload={onDownloadTrace} />;
  const score = onEvaluateTrace && <TracePanel.ScoreButton onClick={onEvaluateTrace} />;
  const hasSide = !!(messagesPanelSlot || feedbackTabSlot || scoresTabSlot);

  return (
    <TracePanel
      traceId={traceId}
      spans={spans}
      anchorSpanId={anchorSpanId}
      entityType={entityType}
      selectedSpanId={initialSpanId}
      onSpanSelect={onSpanSelect}
      searchQuery={searchQuery}
      onSearchQueryChange={onSearchQueryChange}
      spanView={spanView}
      onSpanViewChange={onSpanViewChange}
      sideView={controlledSideView ?? ownSideView}
      onSideViewChange={view => {
        setOwnSideView(view);
        if (view === 'messages' || view === 'feedback' || view === 'scores') onSideViewChange?.(view);
      }}
      onClose={onClose}
      navigation={navigation}
    >
      <TracePanel.Frame
        title={title ?? (isOnTracePage ? 'Trace Timeline' : undefined)}
        size={size}
        depth={depth}
        banner={headerSlot}
        header={
          isOnTracePage ? (
            <TracePanel.Header
              title={<TracePanel.PageHeading usage={usage} />}
              actions={
                <>
                  {headerActionsSlot}
                  {score}
                  {download}
                </>
              }
            />
          ) : (
            <TracePanel.Header
              navigation={<TracePanel.Navigation onPrevious={onPrevious} onNext={onNext} />}
              title={<TracePanel.TraceId />}
              actions={
                <>
                  {headerActionsSlot}
                  {score}
                  {onSaveAsDatasetItem && <TracePanel.DatasetButton onSaveAsDatasetItem={onSaveAsDatasetItem} />}
                  <TracePanel.OpenPageButton />
                  {download}
                  <TracePanel.CloseButton />
                </>
              }
            />
          )
        }
        summary={
          !isOnTracePage && (
            <FixtureTraceSlot skeleton={<TracePanel.SummarySkeleton />}>
              <TracePanel.Summary
                entity={<TracePanel.Entity />}
                status={<TracePanel.Status />}
                stats={<TracePanel.Stats usage={usage} />}
              />
            </FixtureTraceSlot>
          )
        }
        body={
          <TracePanel.Body
            side={
              hasSide && (
                <FixtureTraceSlot skeleton={<TracePanel.SideSkeleton />}>
                  <TracePanel.Side actions={sideHeaderActions && <SideHeaderActions render={sideHeaderActions} />}>
                    {messagesPanelSlot && (
                      <TracePanel.SideView value="messages">{messagesPanelSlot}</TracePanel.SideView>
                    )}
                    {feedbackTabSlot && traceId && (
                      <TracePanel.SideView value="feedback" count={feedbackTabBadge}>
                        {feedbackTabSlot({ traceId })}
                      </TracePanel.SideView>
                    )}
                    {scoresTabSlot && traceId && (
                      <TracePanel.SideView value="scores" count={scoresTabBadge}>
                        {scoresTabSlot({ traceId, rootSpanId })}
                      </TracePanel.SideView>
                    )}
                  </TracePanel.Side>
                </FixtureTraceSlot>
              )
            }
            main={
              <TracePanel.Main
                toolbar={
                  <TracePanel.SpansToolbar search={<TracePanel.Search />} actions={<TracePanel.SpanViewSwitch />} />
                }
                notices={
                  <>
                    {showUnavailableNotice && <TracePanel.UnavailableFeaturesNotice />}
                    <TracePanel.RootError />
                  </>
                }
                spans={
                  <FixtureTraceSlot skeleton={<TracePanel.SpansSkeleton />}>
                    <TracePanel.Spans
                      featuredSpanIds={featuredSpanIds}
                      streamingTimings={rootStreamingTimings}
                      results={searchResult}
                    />
                  </FixtureTraceSlot>
                }
              />
            }
            span={spanPanelSlot}
          />
        }
      />
    </TracePanel>
  );
}

/** The `sideHeaderActions` render prop, given the side column's width. */
function SideHeaderActions({ render }: { render: (options: { compact: boolean }) => ReactNode }) {
  const { compact } = useTracePanelSide();
  return render({ compact });
}
