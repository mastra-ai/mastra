import { bucketsWindow } from '../../metrics/lib/metrics-buckets';
import type { OnDashboardRangeSelect } from './definition';
import type { DragSelectionRange } from '@/ds/primitives/charts/drag-selection';

/**
 * A chart's `onZoom` for the host's `onRangeSelect`: the buckets dragged across, as the time they
 * cover inside the page's `window`. None without a handler, so the chart offers no drag.
 */
export function rangeSelect(
  onRangeSelect: OnDashboardRangeSelect | undefined,
  buckets: readonly { ts: number }[],
  stepHours: number,
  window: { start: Date; end: Date },
): ((range: DragSelectionRange) => void) | undefined {
  if (!onRangeSelect) return undefined;
  return ({ start, end }) => {
    const first = buckets[start];
    const last = buckets[end];
    if (first && last) onRangeSelect(bucketsWindow(first.ts, last.ts, stepHours, window));
  };
}
