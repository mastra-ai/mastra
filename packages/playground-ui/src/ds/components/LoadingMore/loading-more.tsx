import { Spinner } from '@/ds/components/Spinner';
import { Txt } from '@/ds/components/Txt';

export type LoadingMoreProps = {
  /** Announced to assistive tech, e.g. `Loading more traces`. */
  label?: string;
};

/** Under a list's rows while its next page loads. */
export function LoadingMore({ label = 'Loading more' }: LoadingMoreProps) {
  return (
    <div role="status" aria-label={label} className="col-span-full flex items-center justify-center gap-2 py-4">
      <Spinner size="sm" tone="muted" aria-hidden />
      <Txt as="span" variant="body-sm" tone="muted">
        Loading more…
      </Txt>
    </div>
  );
}
