import type { DatasetExperiment } from '@mastra/client-js';
import { useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import type { RenameExperimentPatch } from '../rename-experiment-dialog';
import { sideDurationMs } from './build-comparison-rows';
import type { BuildComparisonRowsParams, ComparisonColumn, ComparisonRow } from './build-comparison-rows';
import { ComparisonItemPayload } from './comparison-item-payload';
import { totalTokens } from './comparison-metric-format';
import { sectionStackClass } from './comparison-section';
import type { ComparisonSideCellProps } from './comparison-side-cell';
import { ComparisonSideSummary, ComparisonSideTitle } from './comparison-side-header';
import type { ComparisonSideMetrics, ScorerSummary } from './comparison-side-header';
import { columnLabel } from './constants';
import { useExperimentsComparison } from './experiments-comparison-context';
import { comparisonCell, comparisonGridRow } from './experiments-comparison-grid';
import { Notice } from '@/ds/components/Notice';
import { Skeleton } from '@/ds/components/Skeleton';
import { Spinner } from '@/ds/components/Spinner';
import { Txt } from '@/ds/components/Txt';
import { focusRingInset } from '@/ds/primitives/transitions';
import { cn } from '@/utils/cn';

const isNumber = (value: number | null): value is number => value != null;

const mean = (values: number[]) =>
  values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

const average = (rows: ComparisonRow[], index: number, scorerId: string) =>
  mean(
    rows
      .map(row => row.sides[index]?.scores.find(score => score.scorerId === scorerId)?.value ?? null)
      .filter(isNumber),
  );

const columnMetrics = (rows: ComparisonRow[], index: number): ComparisonSideMetrics => {
  const sides = rows.flatMap(row => {
    const side = row.sides[index];
    return side?.present ? [side] : [];
  });
  return {
    errorCount: sides.filter(side => side.error).length,
    averageScore: mean(sides.flatMap(side => side.scores.map(score => score.value)).filter(isNumber)),
    averageDurationMs: mean(sides.map(sideDurationMs).filter(isNumber)),
  };
};

/** Per-scorer averages for each column; contenders also carry their delta against the baseline. */
const scorerSummaries = (rows: ComparisonRow[], experimentIds: string[]): ScorerSummary[][] => {
  const scorerIds = [
    ...new Set(rows.flatMap(row => row.sides.flatMap(side => side.scores.map(score => score.scorerId)))),
  ].toSorted();
  return experimentIds.map((_, index) =>
    scorerIds.map(scorerId => {
      const value = average(rows, index, scorerId);
      const baseline = average(rows, 0, scorerId);
      const delta = index > 0 && value != null && baseline != null ? value - baseline : null;
      return { scorerId, average: value, delta };
    }),
  );
};

/**
 * Rows open on click, but their buttons, links and fields keep their own behaviour. Portaled
 * content (tooltips, popovers) bubbles through React yet sits outside the row in the DOM.
 */
const isFromControl = (event: MouseEvent<HTMLElement>) =>
  !(event.target instanceof Element) ||
  !event.currentTarget.contains(event.target) ||
  event.target.closest(
    'a, button, input, select, textarea, [role="button"], [role="link"], [data-slot="collapsible-box-fade"]',
  ) !== null;

/** Selecting text to copy it shouldn't open the item. */
const hasTextSelection = () => Boolean(window.getSelection()?.toString());

export interface ExperimentsComparisonTitlesProps {
  /** Makes the given contender the baseline. */
  onSetBaseline?: (experimentId: string) => void;
  /** When provided, each column title offers to rename its experiment. */
  onRenameExperiment?: (experiment: DatasetExperiment, patch: RenameExperimentPatch) => Promise<void>;
}

/** The column titles. They stay pinned while scrolling down, so every column still says which experiment it is. */
export function ExperimentsComparisonTitles({ onSetBaseline, onRenameExperiment }: ExperimentsComparisonTitlesProps) {
  const { experimentIds, experimentsById } = useExperimentsComparison();

  return (
    <div role="row" className={cn(comparisonGridRow, 'sticky top-0 z-20 bg-background')}>
      <div role="columnheader" aria-label="Items" className={comparisonCell} />
      {experimentIds.map((experimentId, index) => {
        const experiment = experimentsById[experimentId];
        return (
          <div
            key={experimentId}
            role="columnheader"
            aria-label={columnLabel(index)}
            className={cn(comparisonCell, 'border-b')}
          >
            <ComparisonSideTitle
              role={index === 0 ? 'baseline' : 'contender'}
              label={columnLabel(index)}
              experiment={experiment}
              onSetBaseline={index > 0 && onSetBaseline ? () => onSetBaseline(experimentId) : undefined}
              onRename={experiment && onRenameExperiment ? patch => onRenameExperiment(experiment, patch) : undefined}
            />
          </div>
        );
      })}
    </div>
  );
}

function SummaryRow({ children }: { children: (experimentId: string, index: number) => ReactNode }) {
  const { experimentIds } = useExperimentsComparison();
  return (
    <div role="row" aria-label="Summary" className={cn(comparisonGridRow, 'border-b')}>
      <div role="cell" aria-label="Items" className={comparisonCell} />
      {experimentIds.map((experimentId, index) => (
        <div key={experimentId} role="cell" aria-label={columnLabel(index)} className={comparisonCell}>
          {children(experimentId, index)}
        </div>
      ))}
    </div>
  );
}

export interface ExperimentsComparisonSummaryProps {
  /** Shows the total cost and tokens lines. False when the observability storage cannot serve metrics. */
  showUsage?: boolean;
  /** Usage of each experiment, keyed by experiment id, for the total cost and tokens. */
  usageById?: BuildComparisonRowsParams['usageById'];
}

/** Run-level figures of every column, computed from the compared items once the host has their results. */
export function ExperimentsComparisonSummary({ showUsage = false, usageById }: ExperimentsComparisonSummaryProps) {
  const { experimentIds, experimentsById, rows } = useExperimentsComparison();
  const summaries = scorerSummaries(rows, experimentIds);
  const metrics = experimentIds.map((experimentId, index): ComparisonSideMetrics => {
    const summary = usageById?.[experimentId]?.summary;
    return {
      ...columnMetrics(rows, index),
      cost: summary?.estimatedCost,
      costUnit: summary?.costUnit,
      tokens: totalTokens(summary),
    };
  });
  const baselineExperiment = experimentsById[experimentIds[0] ?? ''];

  return (
    <SummaryRow>
      {(experimentId, index) => {
        const experiment = experimentsById[experimentId];
        return (
          <ComparisonSideSummary
            role={index === 0 ? 'baseline' : 'contender'}
            experiment={experiment}
            summary={summaries[index]}
            metrics={metrics[index]}
            baselineMetrics={metrics[0]}
            versionMismatch={
              index > 0 && experiment && baselineExperiment
                ? experiment.datasetVersion !== baselineExperiment.datasetVersion
                : undefined
            }
            showUsage={showUsage}
          />
        );
      }}
    </SummaryRow>
  );
}

/** The summary row while the host loads the results its figures come from. */
export function ExperimentsComparisonSummarySkeleton() {
  return (
    <SummaryRow>
      {() => (
        <div role="status" aria-label="Loading summary" className="flex flex-col gap-2">
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/3" />
        </div>
      )}
    </SummaryRow>
  );
}

/** What a row hands the side it renders: the output expansion it shares with its other sides, and the trace opener. */
export type ExperimentsComparisonSideControls = Pick<
  ComparisonSideCellProps,
  'outputExpanded' | 'onOutputExpandedChange' | 'onShowTrace'
>;

export interface ExperimentsComparisonRowsProps {
  /**
   * One experiment's side of a row: `ExperimentsComparison.SideCell` once the host has the results,
   * `ExperimentsComparison.SideCellSkeleton` while it loads them.
   */
  side: (column: ComparisonColumn, controls: ExperimentsComparisonSideControls) => ReactNode;
}

type ExpandableSection = 'input' | 'groundTruth' | 'output';

/** One item of the comparison. Expanding a section expands the same section in every column of the row. */
function ComparisonRowView({ row, side }: { row: ComparisonRow; side: ExperimentsComparisonRowsProps['side'] }) {
  const { openItem, showTrace } = useExperimentsComparison();
  const [expanded, setExpanded] = useState<Record<ExpandableSection, boolean>>({
    input: false,
    groundTruth: false,
    output: false,
  });
  const expandedProps = (section: ExpandableSection) => ({
    expanded: expanded[section],
    onExpandedChange: (value: boolean) => setExpanded(current => ({ ...current, [section]: value })),
  });
  const onOpen = openItem ? () => openItem(row.itemId) : undefined;

  return (
    <div
      role="row"
      aria-label={row.itemId}
      tabIndex={onOpen ? 0 : undefined}
      onClick={event => {
        if (!onOpen || isFromControl(event) || hasTextSelection()) return;
        onOpen();
      }}
      onKeyDown={event => {
        if (!onOpen || event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
        event.preventDefault();
        onOpen();
      }}
      className={cn(
        comparisonGridRow,
        'border-b',
        onOpen && 'cursor-pointer transition-colors duration-normal ease-out-custom hover:bg-fill-subtle',
        onOpen && focusRingInset,
      )}
    >
      <div role="cell" className={cn(comparisonCell, sectionStackClass)}>
        <ComparisonItemPayload label="Input" value={row.input} {...expandedProps('input')} />
        <ComparisonItemPayload label="Ground truth" value={row.groundTruth} {...expandedProps('groundTruth')} />
      </div>

      {row.sides.map((column, index) => (
        <div key={column.experimentId} role="cell" aria-label={columnLabel(index)} className={comparisonCell}>
          {side(column, {
            outputExpanded: expanded.output,
            onOutputExpandedChange: expandedProps('output').onExpandedChange,
            onShowTrace: showTrace,
          })}
        </div>
      ))}
    </div>
  );
}

/** Every compared item, one row each. */
export function ExperimentsComparisonRows({ side }: ExperimentsComparisonRowsProps) {
  const { rows } = useExperimentsComparison();
  return rows.map(row => <ComparisonRowView key={row.itemId} row={row} side={side} />);
}

/** The table's place while the host loads the comparison and the compared experiments. */
export function ExperimentsComparisonSkeleton() {
  // Centred on the viewport, like the app boot spinner, so swapping from one to the other doesn't shift.
  return (
    <div className="pointer-events-none fixed inset-0 flex items-center justify-center">
      <Spinner />
    </div>
  );
}

/** The table's place when the comparison failed to load. */
export function ExperimentsComparisonError({ error }: { error: Error }) {
  return (
    <Notice variant="warning" title="Error loading comparison">
      <Notice.Message>{error.message}</Notice.Message>
    </Notice>
  );
}

/** The table's place when the compared experiments share no item. */
export function ExperimentsComparisonEmpty() {
  return (
    <Txt as="p" variant="body" tone="muted" className="py-5 text-center">
      No comparison data
    </Txt>
  );
}
