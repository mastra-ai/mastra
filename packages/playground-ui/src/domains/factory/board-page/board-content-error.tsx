import { Notice } from '@/ds/components/Notice';

/** The board when its view failed to load, with a way to ask again. */
export function BoardContentError({ error, onRetry }: { error: Error; onRetry: () => void }) {
  return (
    <div className="p-4">
      <Notice
        variant="destructive"
        className="max-w-xl"
        action={<Notice.Button onClick={onRetry}>Retry</Notice.Button>}
      >
        {error.message || 'Failed to load the board'}
      </Notice>
    </div>
  );
}
