import { TracePanelBody } from './trace-panel-body';
import { TracePanelFrame } from './trace-panel-frame';
import {
  TracePanelCloseButton,
  TracePanelDatasetButton,
  TracePanelDownloadButton,
  TracePanelFeedback,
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
  TracePanelUnavailableFeaturesNotice,
} from './trace-panel-main';
import {
  TracePanelMessages,
  TracePanelMessagesError,
  TracePanelMessagesSkeleton,
  TracePanelOpenFullThreadButton,
} from './trace-panel-messages';
import { TracePanelRoot } from './trace-panel-root';
import { TracePanelSpanDetail } from './trace-panel-span-detail';

/**
 * A trace composed from parts. Layout parts place named slots (`Frame`, `Header`, `Toolbar`, `Body`,
 * `Main`); leaf parts draw the data they are given and report actions through
 * callbacks. Nothing fetches, and no part takes a loading or error flag: while the host loads a part's
 * records, it renders that part's skeleton in the slot (`TracePanel.MetaSkeleton`,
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
 *         <TracePanel.Feedback count={feedback.pagination.total}>
 *           <TraceFeedback />
 *         </TracePanel.Feedback>
 *       </TracePanel.Toolbar>
 *     }
 *     body={
 *       <TracePanel.Body
 * *         main={
 *           <TracePanel.Main
 *             search={<TracePanel.Search />}
 *             notices={<TracePanel.RootError />}
 *             spans={<TracePanel.Spans traceSpans={fullSpans} />}
 *             messages={<TracePanel.Messages spans={fullSpans} renderToolCall={renderToolCall} />}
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
  Feedback: TracePanelFeedback,
  Entity: TracePanelEntity,
  Status: TracePanelStatus,
  Stats: TracePanelStats,
  Body: TracePanelBody,
  Messages: TracePanelMessages,
  MessagesSkeleton: TracePanelMessagesSkeleton,
  MessagesError: TracePanelMessagesError,
  OpenFullThreadButton: TracePanelOpenFullThreadButton,
  Main: TracePanelMain,
  Search: TracePanelSearch,
  Spans: TracePanelSpans,
  SpansSkeleton: TracePanelSpansSkeleton,
  SpansError: TracePanelSpansError,
  RootError: TracePanelRootError,
  UnavailableFeaturesNotice: TracePanelUnavailableFeaturesNotice,
  SpanDetail: TracePanelSpanDetail,
});

export { useTracePanel } from './trace-panel-context';
export type { TraceMainView, TracePanelContextValue, TracePanelSpan, TraceSpanView } from './trace-panel-context';
export type { TracePanelRootProps } from './trace-panel-root';
export type { TracePanelFrameProps } from './trace-panel-frame';
export type { TracePanelBodyProps } from './trace-panel-body';
export type {
  TracePanelDatasetButtonProps,
  TracePanelDownloadButtonProps,
  TracePanelFeedbackProps,
  TracePanelHeaderProps,
  TracePanelMetaProps,
  TracePanelMetaSkeletonProps,
  TracePanelNavigationProps,
  TracePanelPageHeadingProps,
  TracePanelScoreButtonProps,
  TracePanelScoreDialogProps,
  TracePanelScorerPickerProps,
  TracePanelScoresProps,
  TracePanelStatsProps,
  TracePanelToolbarProps,
} from './trace-panel-header';
export type { TracePanelMainProps, TracePanelSpansErrorProps, TracePanelSpansProps } from './trace-panel-main';
export type {
  TracePanelMessagesErrorProps,
  TracePanelMessagesProps,
  TracePanelOpenFullThreadButtonProps,
} from './trace-panel-messages';
export type { TracePanelSpanDetailProps } from './trace-panel-span-detail';
