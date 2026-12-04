import { Notice } from '@mastra/playground-ui/components/Notice';
import { SearchResultSkeleton } from '@mastra/playground-ui/domains/factory/session/thread/search/components/search-result-skeleton';
import { IconArrowRotateClockwise } from '@mastra/playground-ui/icons/central/IconArrowRotateClockwise';

export function GlobalSearchSessionsStatus({
  pending,
  failed,
  onRetry,
}: {
  pending: boolean;
  failed: boolean;
  onRetry: () => void;
}) {
  if (!pending && !failed) return null;

  return (
    <>
      {pending && <SearchResultSkeleton label="Loading sessions" />}
      {failed && (
        <div className="px-3 py-2">
          <Notice
            variant="destructive"
            action={
              <Notice.Button onClick={onRetry}>
                Retry <IconArrowRotateClockwise />
              </Notice.Button>
            }
          >
            Sessions could not be loaded.
          </Notice>
        </div>
      )}
    </>
  );
}
