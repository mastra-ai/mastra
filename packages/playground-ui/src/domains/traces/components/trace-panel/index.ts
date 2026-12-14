import { TracePanelBody } from './trace-panel-body';
import { TracePanelFrame } from './trace-panel-frame';
import {
  TracePanelCloseButton,
  TracePanelDatasetButton,
  TracePanelDownloadButton,
  TracePanelEntity,
  TracePanelHeader,
  TracePanelMeta,
  TracePanelMetaSkeleton,
  TracePanelNavigation,
  TracePanelOpenPageButton,
  TracePanelPageHeading,
  TracePanelScoreButton,
  TracePanelScoreDialog,
  TracePanelScorerPicker,
  TracePanelScorerPickerError,
  TracePanelScorerPickerSkeleton,
  TracePanelStats,
  TracePanelScores,
  TracePanelStatus,
  TracePanelToolbar,
  TracePanelTraceId,
} from './trace-panel-header';
import {
  TracePanelMain,
  TracePanelRootError,
  TracePanelSearch,
  TracePanelSpans,
  TracePanelSpansSkeleton,
  TracePanelSpansError,
  TracePanelSpansToolbar,
  TracePanelSpanViewSwitch,
  TracePanelUnavailableFeaturesNotice,
} from './trace-panel-main';
import { TracePanelRoot } from './trace-panel-root';
import {
  TracePanelMessages,
  TracePanelMessagesError,
  TracePanelMessagesSkeleton,
  TracePanelOpenFullThreadButton,
  TracePanelSide,
  TracePanelSideSkeleton,
} from './trace-panel-side';
import { TracePanelSideView } from './trace-panel-side-view';
import { TracePanelSpanDetail } from './trace-panel-span-detail';

/**
 * A trace composed from parts. Layout parts place named slots (`Frame`, `Header`, `Toolbar`, `Body`,
 * `Side`, `Main`, `SpansToolbar`); leaf parts draw the data they are given and report actions through
 * callbacks. Nothing fetches, and no part takes a loading or error flag: while the host loads a part's
 * records, it renders that part's skeleton in the slot (`TracePanel.MetaSkeleton`, `TracePanel.SideSkeleton`,
 * `TracePanel.SpansSkeleton`, `TracePanel.MessagesSkeleton`, `TracePanel.ScorerPickerSkeleton`…), and the
 * matching `…Error` part when they failed. Leave a slot empty to drop its feature, or put any element of your own in it.
 *
 * @example
 * <TracePanel traceId={id} spans={lightSpans} selectedSpanId={spanId} onSpanSelect={setSpanId} onClose={close}>
 *   <TracePanel.Frame
 *     header={
 *       <TracePanel.Header
 *         navigation={<TracePanel.Navigation onPrevious={previous} onNext={next} />}
 *         title={<TracePanel.TraceId />}
 *         meta={<TracePanel.Meta entity={<TracePanel.Entity />} status={<TracePanel.Status />} stats={<TracePanel.Stats usage={usage} />} />}
 *         actions={<TracePanel.CloseButton />}
 *       />
 *     }
 *     toolbar={
 *       <TracePanel.Toolbar end={<TracePanel.DownloadButton onDownload={download} />}>
 *         <TracePanel.Scores count={scores.pagination.total} action={<TracePanel.ScoreButton />}>
 *           <TraceScores />
 *         </TracePanel.Scores>
 *       </TracePanel.Toolbar>
 *     }
 *     body={
 *       <TracePanel.Body
 *         side={
 *           <TracePanel.Side>
 *             <TracePanel.SideView value="messages">
 *               <TracePanel.Messages spans={fullSpans} renderToolCall={renderToolCall} />
 *             </TracePanel.SideView>
 *             <TracePanel.SideView value="feedback" count={feedback.pagination.total}>
 *               <TraceFeedback />
 *             </TracePanel.SideView>
 *           </TracePanel.Side>
 *         }
 *         main={
 *           <TracePanel.Main
 *             toolbar={<TracePanel.SpansToolbar search={<TracePanel.Search />} actions={<TracePanel.SpanViewSwitch />} />}
 *             notices={<TracePanel.RootError />}
 *             spans={<TracePanel.Spans traceSpans={fullSpans} />}
 *           />
 *         }
 *         span={
 *           <TracePanel.SpanDetail span={selectedSpan}>
 *             <SpanDataPanel.Tab value="details">
 *               <SpanDataPanel.Details />
 *             </SpanDataPanel.Tab>
 *             <SpanDataPanel.Tab value="output">
 *               <SpanDataPanel.Output traceSpans={fullSpans} />
 *             </SpanDataPanel.Tab>
 *           </TracePanel.SpanDetail>
 *         }
 *       />
 *     }
 *     dialogs={
 *       <TracePanel.ScoreDialog>
 *         <ScorerPicker />
 *       </TracePanel.ScoreDialog>
 *     }
 *   />
 * </TracePanel>
 *
 * // Mounted only while the dialog is open: the component that calls the hook picks the state.
 * function ScorerPicker() {
 *   const { data, isLoading, error } = useScorers();
 *   if (isLoading) return <TracePanel.ScorerPickerSkeleton />;
 *   if (error) return <TracePanel.ScorerPickerError />;
 *   return <TracePanel.ScorerPicker scorers={data} onTriggerScorer={runScorer} />;
 * }
 */
export const TracePanel = Object.assign(TracePanelRoot, {
  Frame: TracePanelFrame,
  Header: TracePanelHeader,
  Navigation: TracePanelNavigation,
  TraceId: TracePanelTraceId,
  PageHeading: TracePanelPageHeading,
  ScoreButton: TracePanelScoreButton,
  ScoreDialog: TracePanelScoreDialog,
  ScorerPicker: TracePanelScorerPicker,
  ScorerPickerSkeleton: TracePanelScorerPickerSkeleton,
  ScorerPickerError: TracePanelScorerPickerError,
  DatasetButton: TracePanelDatasetButton,
  OpenPageButton: TracePanelOpenPageButton,
  DownloadButton: TracePanelDownloadButton,
  CloseButton: TracePanelCloseButton,
  Meta: TracePanelMeta,
  MetaSkeleton: TracePanelMetaSkeleton,
  Toolbar: TracePanelToolbar,
  Scores: TracePanelScores,
  Entity: TracePanelEntity,
  Status: TracePanelStatus,
  Stats: TracePanelStats,
  Body: TracePanelBody,
  Side: TracePanelSide,
  SideView: TracePanelSideView,
  SideSkeleton: TracePanelSideSkeleton,
  Messages: TracePanelMessages,
  MessagesSkeleton: TracePanelMessagesSkeleton,
  MessagesError: TracePanelMessagesError,
  OpenFullThreadButton: TracePanelOpenFullThreadButton,
  Main: TracePanelMain,
  SpansToolbar: TracePanelSpansToolbar,
  Search: TracePanelSearch,
  SpanViewSwitch: TracePanelSpanViewSwitch,
  Spans: TracePanelSpans,
  SpansSkeleton: TracePanelSpansSkeleton,
  SpansError: TracePanelSpansError,
  RootError: TracePanelRootError,
  UnavailableFeaturesNotice: TracePanelUnavailableFeaturesNotice,
  SpanDetail: TracePanelSpanDetail,
});

export { useTracePanel } from './trace-panel-context';
export type { TracePanelContextValue, TracePanelSpan, TraceSideView, TraceSpanView } from './trace-panel-context';
export { useTracePanelSide } from './trace-panel-side-context';
export type { TracePanelSideViewProps } from './trace-panel-side-view';
export type { TracePanelSideContextValue } from './trace-panel-side-context';
export type { TracePanelRootProps } from './trace-panel-root';
export type { TracePanelFrameProps } from './trace-panel-frame';
export type { TracePanelBodyProps } from './trace-panel-body';
export type {
  TracePanelDatasetButtonProps,
  TracePanelDownloadButtonProps,
  TracePanelHeaderProps,
  TracePanelMetaProps,
  TracePanelNavigationProps,
  TracePanelPageHeadingProps,
  TracePanelScoreButtonProps,
  TracePanelScoreDialogProps,
  TracePanelScorerPickerProps,
  TracePanelScoresProps,
  TracePanelStatsProps,
  TracePanelToolbarProps,
} from './trace-panel-header';
export type {
  TracePanelMainProps,
  TracePanelSpansErrorProps,
  TracePanelSpansProps,
  TracePanelSpansToolbarProps,
} from './trace-panel-main';
export type {
  TracePanelMessagesErrorProps,
  TracePanelMessagesProps,
  TracePanelOpenFullThreadButtonProps,
  TracePanelSideProps,
} from './trace-panel-side';
export type { TracePanelSpanDetailProps } from './trace-panel-span-detail';
