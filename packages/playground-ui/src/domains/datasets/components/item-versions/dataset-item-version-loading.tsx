import { Txt } from '@/ds/components/Txt';

/** A column's details while the host loads that version. */
export function DatasetItemVersionLoading() {
  return (
    <Txt as="p" variant="body" tone="muted" role="status">
      Loading...
    </Txt>
  );
}
