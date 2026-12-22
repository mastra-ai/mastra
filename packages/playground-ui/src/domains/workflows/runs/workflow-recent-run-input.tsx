import { formatRunInput } from './format-run-input';

import { Txt } from '@/ds/components/Txt';

export interface WorkflowRecentRunInputProps {
  /** What the run was started with, as the run's `payload` holds it. */
  input: unknown;
}

/** A one-line preview of a run's input, to put under its row. */
export function WorkflowRecentRunInput({ input }: WorkflowRecentRunInputProps) {
  const text = formatRunInput(input);
  if (text === undefined) return null;

  return (
    <Txt as="span" variant="caption" tone="muted" truncate className="block w-full min-w-0">
      {text}
    </Txt>
  );
}
