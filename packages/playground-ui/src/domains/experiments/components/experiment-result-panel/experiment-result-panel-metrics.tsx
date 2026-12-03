'use client';

import type { ExperimentItemUsage } from '@mastra/react/hooks/experiments';
import type { ReactNode } from 'react';
import { sideDurationMs } from '../comparison/build-comparison-rows';
import { MetricList, MetricRow } from '../comparison/comparison-metric-list';
import { itemMetrics } from '../comparison/item-metrics';
import { ExperimentResultsTagPicker } from '../experiment-results-tag-picker';
import { useExperimentResultPanel } from './experiment-result-panel-context';
import { ComputedTag } from '@/domains/observability';
import { ReviewStatusBadge } from '@/domains/review/components/review-status-badge';
import { CopyButton } from '@/ds/components/CopyButton';
import { Skeleton } from '@/ds/components/Skeleton';
import { IconCalendar1 } from '@/ds/icons/central/IconCalendar1';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { IconFingerPrint1 } from '@/ds/icons/central/IconFingerPrint1';
import { IconTag } from '@/ds/icons/central/IconTag';
import { CircleDotIcon } from '@/ds/icons/CircleDotIcon';
import { usePendingAction } from '@/hooks/use-pending-action';
import { cn } from '@/utils/cn';
import { formatDate } from '@/utils/date-format';
import { getShortId } from '@/utils/id';
import { toast } from '@/utils/toast';

/** The result's figures, as rows: `Usage` (or `UsageSkeleton`), `Details`, `Tags`, `Scores`. */
export function ExperimentResultPanelMetrics({ children }: { children: ReactNode }) {
  return <MetricList>{children}</MetricList>;
}

/** Cost, duration and tokens of the run. Without `usage` (a workflow, or a store without metrics), only the duration. */
export function ExperimentResultPanelUsage({ usage }: { usage?: ExperimentItemUsage }) {
  const { result } = useExperimentResultPanel();
  const metrics = itemMetrics({
    usage,
    showUsage: usage !== undefined,
    durationMs: sideDurationMs(result),
    scores: [],
  });
  return metrics.map(metric => <MetricRow key={metric.id} metric={metric} />);
}

const isAgentRun = (targetType: string | null | undefined) => targetType == null || targetType === 'agent';

/**
 * The run's figures while the host loads its usage. Only agent runs report usage, so their cost and tokens rows hold
 * a skeleton meanwhile and the panel doesn't shift once it lands; other runs show their duration only.
 */
export function ExperimentResultPanelUsageSkeleton() {
  const { result } = useExperimentResultPanel();
  if (!isAgentRun(result.targetType)) return <ExperimentResultPanelUsage />;
  const placeholder = <Skeleton aria-hidden className="h-4 w-14" />;
  const metrics = itemMetrics({ showUsage: true, durationMs: sideDurationMs(result), scores: [] }).map(metric =>
    metric.id === 'cost' || metric.id === 'tokens' ? { ...metric, value: placeholder } : metric,
  );
  return metrics.map(metric => <MetricRow key={metric.id} metric={metric} />);
}

/** The dataset item the result is for, when it ran and its review status. */
export function ExperimentResultPanelDetails() {
  const { result } = useExperimentResultPanel();
  return (
    <>
      <MetricRow
        metric={{
          id: 'item-id',
          icon: <IconFingerPrint1 />,
          label: 'Item Id',
          value: (
            <span className="flex items-center gap-1.5">
              <span className="font-mono" title={result.itemId}>
                {getShortId(result.itemId)}
              </span>
              <CopyButton content={result.itemId} tooltip="Copy item ID to clipboard" variant="link" />
            </span>
          ),
          delta: null,
        }}
      />
      {result.createdAt && (
        <MetricRow
          metric={{
            id: 'created',
            icon: <IconCalendar1 />,
            label: 'Created',
            value: formatDate(result.createdAt, 'date-time'),
            delta: null,
          }}
        />
      )}
      {result.status && (
        <MetricRow
          metric={{
            id: 'status',
            icon: <CircleDotIcon />,
            label: 'Status',
            value: <ReviewStatusBadge status={result.status} />,
            delta: null,
          }}
        />
      )}
    </>
  );
}

export interface ExperimentResultPanelTagsProps {
  /** Makes the tags editable (remove via badge, add via picker); they hold still until it settles. */
  onTagsChange?: (tags: string[]) => Promise<unknown>;
  /** Known tags offered by the picker. */
  tagVocabulary?: string[];
}

function EditableTags({
  tags,
  onTagsChange,
  tagVocabulary,
}: {
  tags: string[];
  onTagsChange: (tags: string[]) => Promise<unknown>;
  tagVocabulary: string[];
}) {
  const { result } = useExperimentResultPanel();
  const tagging = usePendingAction(onTagsChange, {
    onError: error => toast.error(`Failed to update tags: ${error instanceof Error ? error.message : 'Unknown error'}`),
  });
  return (
    <div className="flex flex-wrap items-center justify-end gap-1.5">
      {tags.map(tag => (
        <ComputedTag key={tag} value={tag} className="gap-1 pr-1">
          {tag}
          <button
            type="button"
            aria-label={`Remove tag ${tag}`}
            disabled={tagging.isRunning}
            onClick={() => void tagging.run(tags.filter(t => t !== tag))}
            className="cursor-pointer rounded-sm hover:opacity-70 disabled:opacity-50"
          >
            <IconCrossMedium className="size-icon-xs" />
          </button>
        </ComputedTag>
      ))}
      <ExperimentResultsTagPicker
        selectedResults={[result]}
        vocabulary={tagVocabulary}
        onAddTag={tag => void tagging.run([...tags, tag])}
        disabled={tagging.isRunning}
        variant="ghost"
      />
    </div>
  );
}

/** The result's tags: editable with `onTagsChange`, read-only otherwise (and hidden when it has none). */
export function ExperimentResultPanelTags({ onTagsChange, tagVocabulary = [] }: ExperimentResultPanelTagsProps) {
  const { result } = useExperimentResultPanel();
  const tags = Array.isArray(result.tags) ? result.tags : [];
  if (!onTagsChange && tags.length === 0) return null;
  return (
    <MetricRow
      metric={{
        id: 'tags',
        icon: <IconTag />,
        label: 'Tags',
        value: onTagsChange ? (
          <EditableTags tags={tags} onTagsChange={onTagsChange} tagVocabulary={tagVocabulary} />
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {tags.map(tag => (
              <ComputedTag key={tag} value={tag}>
                {tag}
              </ComputedTag>
            ))}
          </div>
        ),
        delta: null,
      }}
    />
  );
}

export type ExperimentResultPanelScore = { id: string; scorerId: string; score: number; reason?: string | null };

export interface ExperimentResultPanelScoresProps {
  scores: ExperimentResultPanelScore[];
  /** Opens a score (e.g. in a sibling drawer) instead of linking each scorer to its page. */
  onScoreClick?: (scoreId: string) => void;
  /** The open score, marked as pressed. */
  featuredScoreId?: string | null;
}

/** Scorer key that opens the score in the sibling drawer instead of linking to the scorer page. */
function ScoreButton({ scorerId, featured, onClick }: { scorerId: string; featured: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={featured}
      onClick={onClick}
      className={cn(
        'min-w-0 cursor-pointer truncate hover:text-foreground hover:underline',
        featured && 'text-foreground',
      )}
    >
      {scorerId}
    </button>
  );
}

/** One row per score, with the scorer's reason in a hover card. */
export function ExperimentResultPanelScores({
  scores,
  onScoreClick,
  featuredScoreId,
}: ExperimentResultPanelScoresProps) {
  const metrics = itemMetrics({
    showUsage: false,
    durationMs: null,
    scores: scores.map(score => ({
      id: score.id,
      scorerId: score.scorerId,
      value: score.score,
      reason: score.reason,
      label: onScoreClick ? (
        <ScoreButton
          scorerId={score.scorerId}
          featured={featuredScoreId === score.id}
          onClick={() => onScoreClick(score.id)}
        />
      ) : undefined,
    })),
  });
  return metrics.map(metric => <MetricRow key={metric.id} metric={metric} />);
}
