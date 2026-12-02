import { Txt } from '@/ds/components/Txt/Txt';

export type TracesListLoadingMoreProps = {
  /** Announced and shown under the rows, e.g. `Loading more traces`. */
  label: string;
};

/** Under the rows while the host loads the next page. */
export function TracesListLoadingMore({ label }: TracesListLoadingMoreProps) {
  return (
    <div role="status" aria-label={label} className="col-span-full flex justify-center py-4">
      <Txt variant="body" tone="muted">
        {label}…
      </Txt>
    </div>
  );
}
