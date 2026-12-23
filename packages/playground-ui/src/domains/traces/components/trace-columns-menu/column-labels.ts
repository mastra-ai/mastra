import type { TraceOptionalColumn } from '../../trace-list-columns';

/** Each optional column's name in the picker. */
export const COLUMN_LABELS: Record<TraceOptionalColumn, string> = {
  type: 'Primitive type',
  input: 'Input',
  output: 'Output',
  duration: 'Duration',
  traceCount: 'Messages',
  timeToFirstChunk: 'Time to first chunk',
  timeToFirstToken: 'Time to first token',
  endTime: 'End',
  environment: 'Environment',
  model: 'Model',
  provider: 'Provider',
  inputTokens: 'Input tokens',
  outputTokens: 'Output tokens',
  totalTokens: 'Total tokens',
  estimatedCost: 'Estimated cost',
};
