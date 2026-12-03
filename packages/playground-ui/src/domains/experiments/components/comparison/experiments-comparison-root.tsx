import type { DatasetExperiment } from '@mastra/client-js';
import { useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { ComparisonRow } from './build-comparison-rows';
import { ExperimentsComparisonContext } from './experiments-comparison-context';
import { Spinner } from '@/ds/components/Spinner';

export interface ExperimentsComparisonProps {
  /** The baseline first, then the contenders in column order. */
  experimentIds: string[];
  experimentsById: Record<string, DatasetExperiment | undefined>;
  /** One row per compared item: `buildComparisonRows` over the comparison, results, scores and usage the host loaded. */
  rows: ComparisonRow[];
  /**
   * Renders the dataset item of a clicked row, e.g. a `DatasetItemPanel`. It stays rendered
   * while closed (`itemId` undefined) so a drawer can animate. Omit it and rows don't open.
   */
  itemPanel?: (item: { itemId?: string; onClose: () => void }) => ReactNode;
  /** Renders the trace of a cell, like `itemPanel`. Omit it and cells offer no trace link. */
  tracePanel?: (trace: { traceId?: string; onClose: () => void }) => ReactNode;
  /** `ExperimentsComparison.Titles`, the summary (or its skeleton) and `ExperimentsComparison.Rows`. */
  children: ReactNode;
}

/**
 * Comparison table of a baseline and one or more contender experiments, from what the host loaded. Every item
 * is a row, with each experiment side by side so a change reads as a diff against the baseline.
 */
export function ExperimentsComparisonRoot({
  experimentIds,
  experimentsById,
  rows,
  itemPanel,
  tracePanel,
  children,
}: ExperimentsComparisonProps) {
  const [selectedItemId, setSelectedItemId] = useState<string>();
  const [featuredTraceId, setFeaturedTraceId] = useState<string>();
  // One drawer at a time: the item and the trace replace each other.
  const openItem = (itemId: string) => {
    setFeaturedTraceId(undefined);
    setSelectedItemId(itemId);
  };
  const showTrace = (traceId: string) => {
    setSelectedItemId(undefined);
    setFeaturedTraceId(traceId);
  };
  const columns: CSSProperties & Record<'--compare-cols', number> = { '--compare-cols': experimentIds.length };

  return (
    <ExperimentsComparisonContext.Provider
      value={{
        experimentIds,
        experimentsById,
        rows,
        openItem: itemPanel ? openItem : undefined,
        showTrace: tracePanel ? showTrace : undefined,
      }}
    >
      <div
        role="table"
        aria-label="Experiments comparison"
        // The column minimums set the width: max-content would stretch columns to the unwrapped text.
        className="grid min-w-[calc(22rem_+_var(--compare-cols)_*_32rem)]"
        style={columns}
      >
        {children}
      </div>
      {itemPanel?.({ itemId: selectedItemId, onClose: () => setSelectedItemId(undefined) })}
      {tracePanel?.({ traceId: featuredTraceId, onClose: () => setFeaturedTraceId(undefined) })}
    </ExperimentsComparisonContext.Provider>
  );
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
