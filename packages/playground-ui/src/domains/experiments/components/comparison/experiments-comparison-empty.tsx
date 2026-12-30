import { Txt } from '@/ds/components/Txt';

/** The table's place when the compared experiments share no item. */
export function ExperimentsComparisonEmpty() {
  return (
    <div className="py-6">
      <Txt as="p" variant="body" tone="muted" align="center">
        No comparison data
      </Txt>
    </div>
  );
}
