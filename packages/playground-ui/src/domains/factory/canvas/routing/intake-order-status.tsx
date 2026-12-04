import { GrowIn } from '../canvas-frame';
import { intakeOrderStatusLines } from './intake-order-status-lines';
import { Notice } from '@/ds/components/Notice';

/** How the saved order compares with the old route list, whether that list still files cards, and unsaved changes. */
export function IntakeOrderStatus({
  order,
  changed,
}: {
  order: {
    origin: string;
    evaluator: string;
    comparison: { compared: number; differing: number; notRouted: number };
  };
  changed: boolean;
}) {
  const lines = intakeOrderStatusLines(order, changed);
  if (lines.length === 0) return null;
  // Pulled up by the column's gap and spaced back inside, so a notice that shows up mid-page eases the boards down.
  return (
    <GrowIn className="-mt-3">
      <Notice variant="info" className="mt-3">
        <span className="flex flex-col gap-1">
          {lines.map(line => (
            <span key={line}>{line}</span>
          ))}
        </span>
      </Notice>
    </GrowIn>
  );
}
