import type { DatasetExperimentResult } from '@mastra/client-js';
import type { ReactNode } from 'react';

/**
 * Minimal shape shared by every surface that lists dataset items (experiment results, review queue).
 * `DatasetExperimentResult` and the review `ReviewItem` both satisfy it.
 */
export type ExperimentResultsListItem = {
  id: string;
  itemId: string;
  input?: unknown;
  output?: unknown;
  targetType?: DatasetExperimentResult['targetType'];
  error?: unknown;
  status?: DatasetExperimentResult['status'] | null;
  tags?: string[] | null;
  /** Inline scores, used by the summary scores column. */
  scores?: Record<string, number> | Array<{ score: number | null }> | null;
  /** When the run started; with `completedAt`, drives the duration column. */
  startedAt?: string | Date | null;
  /** When the run finished; with `startedAt`, drives the duration column. */
  completedAt?: string | Date | null;
  /** The run's trace, e.g. to read its usage. */
  traceId?: string | null;
};

/** A column defined once: its grid track, its header cell and the cell it draws for a row. */
export type ExperimentResultsListColumn = {
  /** Stable id, the React key of the column's cells. */
  key: string;
  /** The column's grid track, e.g. `7rem`, `20rem` or `auto`. */
  width: string;
  /** The header cell, e.g. `<DataList.TopCell>Input</DataList.TopCell>`. */
  header: ReactNode;
  /** The cell drawn for a row. */
  cell: (result: ExperimentResultsListItem) => ReactNode;
};

/** Row checkboxes: the checked results, and how to toggle one (or all, which adds a select-all checkbox). */
export interface ExperimentResultsListSelection {
  selectedIds: Set<string>;
  onToggle: (resultId: string) => void;
  onToggleAll?: () => void;
}
