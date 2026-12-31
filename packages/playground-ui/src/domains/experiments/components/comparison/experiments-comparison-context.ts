import type { DatasetExperiment } from '@mastra/client-js';
import { createContext, useContext } from 'react';
import type { ComparisonRow } from './build-comparison-rows';

export type ExperimentsComparisonContextValue = {
  /** The baseline first, then the contenders in column order. */
  experimentIds: string[];
  experimentsById: Record<string, DatasetExperiment | undefined>;
  /** One row per compared item, built by the host with `buildComparisonRows`. */
  rows: ComparisonRow[];
  /** Opens an item in the host's item panel; undefined when the host renders none. */
  openItem?: (itemId: string) => void;
  /** Opens a trace in the host's trace panel; undefined when the host renders none. */
  showTrace?: (traceId: string) => void;
};

export const ExperimentsComparisonContext = createContext<ExperimentsComparisonContextValue | undefined>(undefined);

export function useExperimentsComparison(): ExperimentsComparisonContextValue {
  const context = useContext(ExperimentsComparisonContext);
  if (!context) throw new Error('ExperimentsComparison parts must be rendered inside <ExperimentsComparison>.');
  return context;
}
