import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt/Txt';

export type TracesListLoadMoreErrorProps = {
  /** Says which page failed, e.g. `Could not load more traces.` */
  label: string;
  /** Asks for the failed page again (e.g. the list's `fetchNextPage`). */
  onRetry: () => void;
};

/** Under the rows when the next page failed: the loaded rows stay, and "Try again" asks for the page again. */
export function TracesListLoadMoreError({ label, onRetry }: TracesListLoadMoreErrorProps) {
  return (
    <div role="alert" className="col-span-full flex items-center justify-center gap-2 py-4">
      <Txt variant="body" tone="muted">
        {label}
      </Txt>
      <Button size="sm" variant="ghost" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}
