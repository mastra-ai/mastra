import { ListHeading } from '../list-heading';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';

/** Why the providers did not load, with the host's way to read them again. */
export function ProviderListError({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="flex flex-col gap-1">
      <ListHeading label="Providers">
        {onRetry && (
          <Button type="button" size="sm" variant="ghost" onClick={onRetry}>
            Try again
          </Button>
        )}
      </ListHeading>
      <Txt as="p" variant="caption" className="text-destructive-foreground" role="alert">
        {error instanceof Error ? error.message : 'Failed to load providers.'}
      </Txt>
    </div>
  );
}
