import { GrowIn } from '../canvas-frame';
import { Notice } from '@/ds/components/Notice';

/** Whether the order is still worked out from the rules, and unsaved changes. */
export function IntakeOrderStatus({ order, changed }: { order: { origin: string }; changed: boolean }) {
  const lines: string[] = [];
  if (order.origin === 'derived') lines.push('Worked out from the order of the rules until someone saves an order.');
  if (changed) lines.push('Not saved yet.');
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
