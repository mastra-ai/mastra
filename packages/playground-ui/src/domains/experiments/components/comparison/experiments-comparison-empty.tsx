import { Txt } from '@/ds/components/Txt';

/** The table's place when the compared experiments share no item. */
export function ExperimentsComparisonEmpty() {
  return (
    <Txt as="p" variant="body" tone="muted" className="py-5 text-center">
      No comparison data
    </Txt>
  );
}
