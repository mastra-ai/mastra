import { Fragment, useState } from 'react';
import type { ReactNode } from 'react';
import type { CodeModeCallRow as CodeModeCallRowData } from '../code-mode';
import { CodeModeCallRow } from './code-mode-call-row';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';

/** Rows shown from the start and from the end of a long list; the ones between fold behind a control. */
const HEAD_ROWS = 10;
const TAIL_ROWS = 40;

const moreCalls = (count: number) => `${count} more ${count === 1 ? 'call' : 'calls'}`;

export interface CodeModeCallsRootProps {
  calls: ReadonlyArray<CodeModeCallRowData>;
  /** Whether the program is still running, so running rows shimmer and count up. */
  live?: boolean;
  /** Calls the program made that its result left out. */
  omitted?: number;
  /** Draws one row; defaults to `CodeModeCalls.Row`. */
  renderRow?: (call: CodeModeCallRowData, live: boolean) => ReactNode;
}

const defaultRow = (call: CodeModeCallRowData, live: boolean) => <CodeModeCallRow call={call} live={live} />;

/** Unfinished calls are what the reader is following, so they never fold away. */
const stillOpen = (call: CodeModeCallRowData) => call.status === 'running' || call.status === 'suspended';

type Segment = { shown: CodeModeCallRowData } | { hidden: number; at: number };

/** The rows to draw: the first and last ones and every unfinished one, with runs of folded rows between. */
function segments(calls: ReadonlyArray<CodeModeCallRowData>, showAll: boolean): Segment[] {
  if (showAll || calls.length <= HEAD_ROWS + TAIL_ROWS) return calls.map(shown => ({ shown }));
  const out: Segment[] = [];
  calls.forEach((call, index) => {
    if (index < HEAD_ROWS || index >= calls.length - TAIL_ROWS || stillOpen(call)) {
      out.push({ shown: call });
      return;
    }
    const last = out[out.length - 1];
    if (last && 'hidden' in last) last.hidden += 1;
    else out.push({ hidden: 1, at: index });
  });
  return out;
}

/**
 * The nested tool calls a Code Mode program made, one expandable row each. A long list shows its
 * first and last rows and every call still running or waiting, and folds the rest behind a control.
 */
export function CodeModeCallsRoot({
  calls,
  live = false,
  omitted = 0,
  renderRow = defaultRow,
}: CodeModeCallsRootProps) {
  const [showAll, setShowAll] = useState(false);
  if (calls.length === 0 && omitted <= 0) return null;

  return (
    <div data-testid="code-mode-calls" className="flex flex-col">
      {segments(calls, showAll).map(segment =>
        'shown' in segment ? (
          <Fragment key={segment.shown.key}>{renderRow(segment.shown, live)}</Fragment>
        ) : (
          <div key={`folded-${segment.at}`} className="px-1.5 py-1">
            <Button type="button" variant="ghost" size="sm" onClick={() => setShowAll(true)}>
              Show {moreCalls(segment.hidden)}
            </Button>
          </div>
        ),
      )}
      {omitted > 0 && (
        <div className="px-1.5 py-1">
          <Txt as="p" variant="meta" tone="muted" data-testid="code-mode-calls-omitted">
            {moreCalls(omitted)} not recorded
          </Txt>
        </div>
      )}
    </div>
  );
}
