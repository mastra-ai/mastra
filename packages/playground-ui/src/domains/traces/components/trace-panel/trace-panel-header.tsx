import type { GetScorerResponse } from '@mastra/client-js';
import { useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';

import type { TraceUsageSummary } from '../../trace-list-columns';
import { getEntityOpener, useTraceNavigation } from '../trace-navigation';
import { TraceEntityMeta, TraceStatusMeta, TraceSummaryDescription } from '../trace-summary-description';
import { useTracePanel } from './trace-panel-context';
import { SpanScoring } from '@/domains/scores/components/span-scoring';
import type { TriggerScorerArgs } from '@/domains/scores/components/span-scoring';
import { ActionRow } from '@/ds/components/ActionRow';
import { Button } from '@/ds/components/Button';
import { DataPanel } from '@/ds/components/DataPanel';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@/ds/components/Dialog';
import { Notice } from '@/ds/components/Notice';
import { Popover, PopoverContent, PopoverTrigger } from '@/ds/components/Popover';
import { Skeleton } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import { IconArrowInbox } from '@/ds/icons/central/IconArrowInbox';
import { IconChainLink3 } from '@/ds/icons/central/IconChainLink3';
import { IconChatBubble7 } from '@/ds/icons/central/IconChatBubble7';
import { IconFloppyDisk1 } from '@/ds/icons/central/IconFloppyDisk1';
import { IconGauge } from '@/ds/icons/central/IconGauge';
import { ScorersIcon } from '@/ds/icons/ScorersIcon';
import { TraceIcon } from '@/ds/icons/TraceIcon';
import { cn } from '@/lib/utils';

export interface TracePanelHeaderProps {
  /** Before the title, e.g. `TracePanel.Navigation`. */
  navigation?: ReactNode;
  /** Typically `TracePanel.TraceId`, or `TracePanel.PageHeading` on a trace page. */
  title?: ReactNode;
  /** What the trace is, on the right: typically `TracePanel.Meta`. */
  meta?: ReactNode;
  /** After the metadata, typically `TracePanel.CloseButton`. The trace's actions go in `TracePanel.Toolbar`. */
  actions?: ReactNode;
}

/** The header row: navigation and title on the left, the trace's metadata and the close button on the right. */
export function TracePanelHeader({ navigation, title, meta, actions }: TracePanelHeaderProps) {
  return (
    <DataPanel.Header>
      {navigation}
      {title}
      {meta && <div className="ml-auto flex min-w-0 items-center">{meta}</div>}
      {actions && <DataPanel.HeaderActions>{actions}</DataPanel.HeaderActions>}
    </DataPanel.Header>
  );
}

export interface TracePanelMetaProps {
  /** What ran, e.g. `TracePanel.Entity`. */
  entity?: ReactNode;
  /** How it ended, e.g. `TracePanel.Status`. */
  status?: ReactNode;
  /** Timing, tokens and cost, e.g. `TracePanel.Stats`. */
  stats?: ReactNode;
}

/** The trace's metadata for the header's `meta` slot: what ran, how it ended, then the numbers. Renders nothing without a root span. */
export function TracePanelMeta(props: TracePanelMetaProps) {
  const { rootSpan } = useTracePanel();
  if (!rootSpan) return null;
  return <TracePanelMetaRow {...props} />;
}

export interface TracePanelMetaSkeletonProps {
  /** Holds the token and cost stats too: set it when the host passes `usage` to `TracePanel.Stats`. */
  usage?: boolean;
}

/** The header's metadata while the host loads the trace: render it in the header's `meta` slot. */
export function TracePanelMetaSkeleton({ usage = false }: TracePanelMetaSkeletonProps) {
  return (
    // The same row as `TracePanel.Meta`, a bar standing in for each pill's text, so nothing moves when the trace lands.
    <div role="status" aria-label="Loading trace metadata" className="flex min-w-0 items-center">
      <TracePanelMetaRow
        entity={<MetaSkeleton className="w-28" />}
        status={
          <DataPanel.Meta flush>
            <Skeleton className="h-5 w-16" />
          </DataPanel.Meta>
        }
        stats={
          <DataPanel.Metadata>
            <MetaSkeleton className="w-18" />
            <MetaSkeleton className="w-14" />
            {usage && (
              <>
                <MetaSkeleton className="w-13" />
                <MetaSkeleton className="w-11" />
                <MetaSkeleton className="w-15" />
              </>
            )}
          </DataPanel.Metadata>
        }
      />
    </div>
  );
}

function MetaSkeleton({ className }: { className: string }) {
  return (
    <DataPanel.Meta>
      <Skeleton className={cn('h-3.5', className)} />
    </DataPanel.Meta>
  );
}

function TracePanelMetaRow({ entity, status, stats }: TracePanelMetaProps) {
  const labelled = Boolean(entity || status);
  return (
    <>
      {labelled && (
        <DataPanel.Metadata>
          {entity}
          {status}
        </DataPanel.Metadata>
      )}
      {labelled &&
        stats && (
          // `ml-3 mr-1`: the status badge before it is flush while the stats after it are padded pills, so the
          // uneven margins put the same space on both sides.
          <div aria-hidden="true" className="mr-1 ml-3 h-4 w-px shrink-0 bg-border-strong" />
        )}
      {stats}
    </>
  );
}

export interface TracePanelToolbarProps {
  /** The actions on the trace, on the left, e.g. `TracePanel.Scores` and a recording review. */
  children?: ReactNode;
  /** On the right, e.g. `TracePanel.DatasetButton`, `TracePanel.OpenPageButton`, `TracePanel.DownloadButton`. */
  end?: ReactNode;
}

/** The row of actions on the trace, between the header and the body. Renders nothing when both groups are empty. */
export function TracePanelToolbar({ children, end }: TracePanelToolbarProps) {
  if (!children && !end) return null;
  return (
    <ActionRow docked role="toolbar" aria-label="Trace actions">
      <ActionRow.Start>{children}</ActionRow.Start>
      {end && <ActionRow.End>{end}</ActionRow.End>}
    </ActionRow>
  );
}

export interface TracePanelScoresProps {
  /** How many scores the trace has, shown on the trigger. */
  count?: number;
  /** In the popover's header, typically `TracePanel.ScoreButton`. */
  action?: ReactNode;
  /** The scores, e.g. a `TraceScoresListView`. Mounted only while the popover is open, so they load on demand. */
  children: ReactNode;
}

/**
 * "Scores" and the popover it opens: the trace's scores under a header holding `action`. It opens again once a
 * scorer started from `TracePanel.ScorerPicker`, so the reader sees the new score land.
 */
export function TracePanelScores({ count, action, children }: TracePanelScoresProps) {
  const { rootSpan, isScoresOpen, setScoresOpen } = useTracePanel();
  return (
    <Popover open={isScoresOpen} onOpenChange={setScoresOpen}>
      <PopoverTrigger variant="ghost" size="sm" disabled={!rootSpan}>
        <ScorersIcon />
        Scores
        {count !== undefined && (
          <Txt as="span" variant="meta" tone="faint" numeric>
            {count}
          </Txt>
        )}
      </PopoverTrigger>
      <PopoverContent padding="flush" align="start" fill aria-label="Trace scores" className="max-h-120 w-100">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-surface-rim px-3 py-2">
          <Txt as="h2" variant="card-title">
            Scores
          </Txt>
          {action}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-3">{isScoresOpen && children}</div>
      </PopoverContent>
    </Popover>
  );
}

export interface TracePanelFeedbackProps {
  /** How much feedback the trace has, shown on the trigger. */
  count?: number;
  /** The feedback thread, e.g. a `FeedbackThread` with its composer and items. Mounted only while the popover is open. */
  children: ReactNode;
}

/** "Feedback" and the popover it opens: the trace's feedback thread, where the reader reads and adds feedback. */
export function TracePanelFeedback({ count, children }: TracePanelFeedbackProps) {
  const { rootSpan } = useTracePanel();
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger variant="ghost" size="sm" disabled={!rootSpan}>
        <IconChatBubble7 />
        Feedback
        {count !== undefined && (
          <Txt as="span" variant="meta" tone="faint" numeric>
            {count}
          </Txt>
        )}
      </PopoverTrigger>
      <PopoverContent padding="flush" align="start" fill aria-label="Trace feedback" className="max-h-120 w-100">
        <div className="flex shrink-0 items-center border-b border-surface-rim px-3 py-2">
          <Txt as="h2" variant="card-title">
            Feedback
          </Txt>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-3">{open && children}</div>
      </PopoverContent>
    </Popover>
  );
}

export interface TracePanelNavigationProps {
  onPrevious?: () => void;
  onNext?: () => void;
}

/** Steps to the previous or next trace of the host's list; renders nothing without either. */
export function TracePanelNavigation({ onPrevious, onNext }: TracePanelNavigationProps) {
  if (!onPrevious && !onNext) return null;
  return (
    <DataPanel.NextPrevNav
      onPrevious={onPrevious}
      onNext={onNext}
      previousLabel="Go to previous trace"
      nextLabel="Go to next trace"
    />
  );
}

/** The trace id, short and copyable, as the drawer's heading. */
export function TracePanelTraceId() {
  const { traceId } = useTracePanel();
  return (
    <DataPanel.HeaderContent>
      <DataPanel.Heading>
        <span className="sr-only">Trace</span>
        <DataPanel.CopyId id={traceId} maxLength={6} ellipsis={false} icon={<TraceIcon />} />
      </DataPanel.Heading>
    </DataPanel.HeaderContent>
  );
}

export interface TracePanelPageHeadingProps {
  /** Token and estimated-cost totals of the trace. */
  usage?: TraceUsageSummary;
  children?: ReactNode;
}

/** The heading of a full trace page: a title with the trace summary under it. The entity opens through the root's navigation. */
export function TracePanelPageHeading({ children = 'Trace Timeline', usage }: TracePanelPageHeadingProps) {
  const { rootSpan } = useTracePanel();
  const onOpenEntity = getEntityOpener(useTraceNavigation(), rootSpan);
  return (
    <DataPanel.HeaderContent>
      <DataPanel.Heading>{children}</DataPanel.Heading>
      {rootSpan && <TraceSummaryDescription rootSpan={rootSpan} usage={usage} onOpenEntity={onOpenEntity} />}
    </DataPanel.HeaderContent>
  );
}

/** Closes the drawer through the root's `onClose`, set apart from the actions before it. */
export function TracePanelCloseButton() {
  const { onClose } = useTracePanel();
  return (
    <>
      <div aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-border-strong" />
      <DataPanel.CloseButton icon="x" onClick={onClose} label="Close trace" tooltip="Close trace" />
    </>
  );
}

/** Opens the trace on its own page, through the root's `navigation.onOpenTrace`; renders nothing without it. */
export function TracePanelOpenPageButton() {
  const { traceId } = useTracePanel();
  const { onOpenTrace } = useTraceNavigation();
  if (!onOpenTrace || !traceId) return null;
  return (
    <Button size="icon-sm" variant="ghost" tooltip="Open trace page" onClick={() => onOpenTrace(traceId)}>
      <IconChainLink3 />
    </Button>
  );
}

export interface TracePanelDownloadButtonProps {
  /** Loads and saves the trace; the host decides how (Studio: its `useDownloadTraceJson`). The button waits for it to settle. */
  onDownload: (traceId: string) => Promise<unknown>;
}

export function TracePanelDownloadButton({ onDownload }: TracePanelDownloadButtonProps) {
  const { traceId } = useTracePanel();
  const [isDownloading, setDownloading] = useState(false);
  const download = async () => {
    if (isDownloading) return;
    setDownloading(true);
    try {
      await onDownload(traceId);
    } catch {
      // The host reports a failed download (e.g. with a toast); the button is ready for another try.
    } finally {
      setDownloading(false);
    }
  };
  return (
    <Button
      size="icon-sm"
      variant="ghost"
      tooltip="Download trace JSON"
      onClick={() => void download()}
      loading={isDownloading}
    >
      <IconArrowInbox />
    </Button>
  );
}

export interface TracePanelDatasetButtonProps {
  /** Saves the trace as a dataset item; the host owns the dialog. */
  onSaveAsDatasetItem: (args: { traceId: string; rootSpanId: string | undefined }) => void;
}

/** "Add to dataset", waiting for the root span the dataset item is built from. */
export function TracePanelDatasetButton({ onSaveAsDatasetItem }: TracePanelDatasetButtonProps) {
  const { traceId, rootSpan } = useTracePanel();
  return (
    <Button
      icon={<IconFloppyDisk1 />}
      variant="ghost"
      size="sm"
      tooltip="Add the full trace to a dataset"
      onClick={() => onSaveAsDatasetItem({ traceId, rootSpanId: rootSpan?.spanId })}
      disabled={!rootSpan}
    >
      Add to dataset
    </Button>
  );
}

export interface TracePanelScoreButtonProps {
  /** The host's own scoring flow; omitted, it opens the panel's `TracePanel.ScoreDialog`. */
  onClick?: () => void;
}

/** "Score trace", waiting for the root span the scorer would run on. It closes the Scores popover so the dialog takes over. */
export function TracePanelScoreButton({ onClick }: TracePanelScoreButtonProps) {
  const { rootSpan, setScoring, setScoresOpen } = useTracePanel();
  return (
    <Button
      icon={<IconGauge />}
      variant="primary"
      size="sm"
      onClick={() => {
        setScoresOpen(false);
        if (onClick) onClick();
        else setScoring(true);
      }}
      disabled={!rootSpan}
    >
      Score trace
    </Button>
  );
}

export interface TracePanelScoreDialogProps {
  /**
   * What the dialog holds: `TracePanel.ScorerPicker` once the host has the scorers, `TracePanel.ScorerPickerSkeleton`
   * while it loads them, `TracePanel.ScorerPickerError` when that failed. The dialog stays mounted across them.
   */
  children: ReactNode;
}

/**
 * The dialog `TracePanel.ScoreButton` opens. Render it next to `TracePanel.Frame`, not inside it: a dialog
 * nested in the drawer would leave its scorer list inert.
 */
export function TracePanelScoreDialog({ children }: TracePanelScoreDialogProps) {
  const { isScoring, setScoring } = useTracePanel();
  return (
    <Dialog open={isScoring} onOpenChange={setScoring}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>Score trace</DialogTitle>
        </DialogHeader>
        {isScoring && children}
      </DialogContent>
    </Dialog>
  );
}

export interface TracePanelScorerPickerProps {
  /** The scorers to offer (`listScorers`). */
  scorers: Record<string, GetScorerResponse>;
  /** Starts the picked scorer on the root span; resolve once it started. */
  onTriggerScorer: (args: TriggerScorerArgs) => Promise<unknown>;
}

/** Picks a scorer and starts it on the root span. Once it started, the dialog closes and the Scores popover opens. */
export function TracePanelScorerPicker({ scorers, onTriggerScorer }: TracePanelScorerPickerProps) {
  const { traceId, rootSpan, setScoring, setScoresOpen } = useTracePanel();
  if (!traceId || !rootSpan) return null;
  return (
    <SpanScoring
      traceId={traceId}
      spanId={rootSpan.spanId}
      entityType={rootSpan.entityType === 'agent' ? 'Agent' : 'Workflow'}
      isTopLevelSpan={!rootSpan.parentSpanId}
      scorers={scorers}
      onTriggerScorer={onTriggerScorer}
      onSuccess={() => {
        setScoring(false);
        setScoresOpen(true);
      }}
    />
  );
}

/** The scorer picker while the host loads the scorers. */
export function TracePanelScorerPickerSkeleton() {
  return (
    <DialogBody>
      <div role="status" aria-label="Loading scorers" className="flex flex-col gap-2">
        <Skeleton className="h-3 w-24" />
        <Skeleton className="h-8 w-full" />
      </div>
    </DialogBody>
  );
}

/** The scorer picker when the scorers failed to load. */
export function TracePanelScorerPickerError() {
  return (
    <DialogBody>
      <Notice variant="destructive">Failed to load scorers.</Notice>
    </DialogBody>
  );
}

/**
 * The entity the trace ran (agent, workflow…), from the root span. It opens through the root's
 * `navigation.onOpenAgent` / `onOpenWorkflow`, and shows as text without them.
 */
export function TracePanelEntity() {
  const { rootSpan } = useTracePanel();
  const onOpenEntity = getEntityOpener(useTraceNavigation(), rootSpan);
  if (!rootSpan) return null;
  return <TraceEntityMeta rootSpan={rootSpan} onOpenEntity={onOpenEntity} />;
}

/** How the trace ended, from the root span. */
export function TracePanelStatus() {
  const { rootSpan } = useTracePanel();
  if (!rootSpan) return null;
  return <TraceStatusMeta rootSpan={rootSpan} />;
}

export interface TracePanelStatsProps {
  /** Token and estimated-cost totals of the trace. */
  usage?: TraceUsageSummary;
}

/** When the trace started, how long it took, its tokens and cost. */
export function TracePanelStats({ usage }: TracePanelStatsProps) {
  const { rootSpan } = useTracePanel();
  if (!rootSpan) return null;
  return <TraceSummaryDescription rootSpan={rootSpan} usage={usage} showEntity={false} showStatus={false} />;
}
