'use client';

import { formatPayload } from '../../utils/format-payload';
import { ResultOutputSection, ResultToolCallsSection } from '../result-sections';
import { sideAverageScore, sideDurationMs } from './build-comparison-rows';
import type { ComparisonColumn } from './build-comparison-rows';
import { ComparisonMetricList } from './comparison-metric-list';
import type { ComparisonMetric } from './comparison-metric-list';
import { ComparisonPayload } from './comparison-payload';
import { ComparisonSection, sectionStackClass } from './comparison-section';
import { itemMetrics } from './item-metrics';
import { useCompareMetricPreferences } from './use-compare-metric-preferences';
import { Button } from '@/ds/components/Button';
import { CopyButton } from '@/ds/components/CopyButton';
import { Spinner } from '@/ds/components/Spinner';
import { Txt } from '@/ds/components/Txt';
import { TraceIcon } from '@/ds/icons/TraceIcon';

export interface ComparisonSideCellProps {
  /** One experiment's side of the row. Contenders carry their deltas against the baseline. */
  column: ComparisonColumn;
  /** Shows the cost and tokens lines. False when the observability storage cannot serve metrics. */
  showUsage?: boolean;
  /** Shared by every output of the row, so expanding one expands them all. */
  outputExpanded?: boolean;
  onOutputExpandedChange?: (expanded: boolean) => void;
  /** Opens the trace of this side's run. The button only shows when the run has a trace. */
  onShowTrace?: (traceId: string) => void;
}

function sideMetrics(side: ComparisonColumn, showUsage: boolean): ComparisonMetric[] {
  return itemMetrics({
    usage: side.usage,
    showUsage,
    durationMs: sideDurationMs(side),
    costDelta: side.costDelta,
    tokenDelta: side.tokenDelta,
    durationDeltaMs: side.durationDeltaMs,
    averageScore: side.scores.length > 0 ? { value: sideAverageScore(side), delta: side.averageScoreDelta } : undefined,
    scores: side.scores.map(score => ({
      scorerId: score.scorerId,
      value: score.value,
      reason: score.reason,
      delta: side.deltas?.[score.scorerId] ?? null,
    })),
  });
}

/** One experiment's side of an item row while the host loads the experiments' results. */
export function ComparisonSideCellSkeleton() {
  return (
    <div className="flex h-32 items-center justify-center">
      <Spinner aria-label="Loading result" />
    </div>
  );
}

/**
 * One experiment's side of a single item row. Every column renders the exact same
 * sections in the same order so the row can be read as a visual diff.
 */
export function ComparisonSideCell({
  column: data,
  showUsage = false,
  outputExpanded,
  onOutputExpandedChange,
  onShowTrace,
}: ComparisonSideCellProps) {
  const { isMetricVisible } = useCompareMetricPreferences();

  if (!data.present) {
    return (
      <Txt tone="muted" className="py-5 text-center">
        Not present in this experiment
      </Txt>
    );
  }

  const metrics = sideMetrics(data, showUsage).filter(metric => isMetricVisible(metric.id));
  const { traceId } = data;
  const traceAction =
    traceId && onShowTrace ? (
      <Button
        size="icon-sm"
        variant="ghost"
        tooltip="View trace"
        aria-label="View trace"
        onClick={() => onShowTrace(traceId)}
      >
        <TraceIcon />
      </Button>
    ) : undefined;
  const hasMetrics = metrics.length > 0;

  return (
    <div className={sectionStackClass}>
      {hasMetrics && (
        <ComparisonSection title="Metrics" collapsible={false} actions={traceAction}>
          <ComparisonMetricList metrics={metrics} />
        </ComparisonSection>
      )}

      {/* With every metric hidden the Metrics section goes away, so the trace action joins Copy. */}
      <ResultOutputSection
        result={data}
        actions={!hasMetrics && traceAction}
        expanded={outputExpanded}
        onExpandedChange={onOutputExpandedChange}
      />

      <ResultToolCallsSection result={data} />

      {data.comment && (
        <ComparisonSection title="Comment" framed>
          <ComparisonPayload value={data.comment} />
        </ComparisonSection>
      )}

      {data.metadata && Object.keys(data.metadata).length > 0 && (
        <ComparisonSection
          title="Metadata"
          framed
          actions={<CopyButton content={formatPayload(data.metadata)} variant="ghost" />}
        >
          <ComparisonPayload value={data.metadata} />
        </ComparisonSection>
      )}
    </div>
  );
}
