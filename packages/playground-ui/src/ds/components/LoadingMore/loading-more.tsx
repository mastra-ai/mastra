import { Spinner } from '@/ds/components/Spinner';
import { Txt } from '@/ds/components/Txt';

export type LoadingMoreProps = {
  /** The next page is loading. Keep the component mounted and flip this, so screen readers announce the change. */
  loading: boolean;
  /** Announced while loading, e.g. `Loading more traces`. */
  label?: string;
};

/** Under a list's rows: an empty region out of the layout while idle, a spinner and "Loading more…" while the next page loads. */
export function LoadingMore({ loading, label = 'Loading more' }: LoadingMoreProps) {
  return (
    <div role="status" aria-label={label} className={loading ? 'col-span-full' : 'sr-only'}>
      {loading && (
        <div className="flex items-center justify-center gap-2 py-4">
          <Spinner size="sm" tone="muted" aria-hidden />
          <Txt as="span" variant="body-sm" tone="muted" aria-hidden>
            Loading more…
          </Txt>
          <span className="sr-only">{label}</span>
        </div>
      )}
    </div>
  );
}
