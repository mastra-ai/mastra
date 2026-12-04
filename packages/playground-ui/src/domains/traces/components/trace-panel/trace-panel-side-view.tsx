import type { ReactNode } from 'react';
import type { TraceSideView } from './trace-panel-context';

export type TracePanelSideViewProps = {
  /** Which view this is; its label and icon follow from it. */
  value: TraceSideView;
  /** Shown after the label, e.g. the number of feedback comments: `Feedback (3)`. */
  count?: ReactNode;
  /** What the view shows while it is picked, e.g. `TracePanel.Messages`. */
  children: ReactNode;
};

/**
 * One view of the side column. Put the views directly inside `TracePanel.Side` (fragments are fine), in the
 * order their tabs should show; a view left out is not offered.
 */
export function TracePanelSideView({ children }: TracePanelSideViewProps) {
  return children;
}
