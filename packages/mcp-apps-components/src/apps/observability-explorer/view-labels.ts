export type View = 'traces' | 'spans' | 'threads' | 'logs' | 'metrics';

/** Each tab's label. */
export const VIEW_LABELS: Record<View, string> = {
  traces: 'Traces',
  spans: 'Spans',
  threads: 'Threads',
  logs: 'Logs',
  metrics: 'Metrics',
};
