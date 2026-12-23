import type { ReactNode } from 'react';
import type { SpanTab } from '../../types';

export type SpanDataPanelTabProps = {
  /** Which tab this is; its label and icon follow from it. */
  value: SpanTab;
  /** Shown after the label, e.g. the number of feedback comments: `Feedback (3)`. */
  count?: ReactNode;
  /** What the tab shows while it is open, e.g. `SpanDataPanel.Details`. */
  children: ReactNode;
};

/**
 * One tab of the span panel. Put the tabs directly inside `SpanDataPanel` (fragments are fine), in the
 * order they should show; a tab left out is not offered.
 */
export function SpanDataPanelTab({ children }: SpanDataPanelTabProps) {
  return children;
}
