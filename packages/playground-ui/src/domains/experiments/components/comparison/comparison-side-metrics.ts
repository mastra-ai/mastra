export interface ScorerSummary {
  scorerId: string;
  /** Shown instead of the id when known. */
  scorerName?: string;
  average: number | null;
  /** Difference against the baseline average. Null on the baseline. */
  delta: number | null;
}

/** Run-level figures of one column, computed from the compared items. */
export interface ComparisonSideMetrics {
  /** Items this experiment ran, out of every compared item. */
  errorCount: number;
  /** Mean of every score across every scorer. */
  averageScore: number | null;
  /** Mean item run duration, in milliseconds. */
  averageDurationMs: number | null;
  /** Total estimated cost of the experiment. */
  cost?: number;
  costUnit?: string;
  /** Total estimated cost of the scorers' LLM judge calls, apart from `cost`. */
  judgeCost?: number;
  judgeCostUnit?: string;
  /** Total input plus output tokens of the experiment. */
  tokens?: number;
}
