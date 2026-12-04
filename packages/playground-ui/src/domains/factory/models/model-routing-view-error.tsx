import { SettingsSubsection } from '../preferences/settings-subsection';

import { DESCRIPTION, TITLE } from './model-routing-view-root';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';

/** Why the Factory's routing did not load, with the host's way to read it again. */
export function ModelRoutingViewError({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <SettingsSubsection scope="factory" title={TITLE} description={DESCRIPTION}>
      <div className="flex flex-col items-start gap-2">
        <Txt as="p" variant="caption" className="text-destructive-foreground" role="alert">
          {error instanceof Error ? error.message : 'Failed to load model routing.'}
        </Txt>
        {onRetry && (
          <Button type="button" size="sm" onClick={onRetry}>
            Try again
          </Button>
        )}
      </div>
    </SettingsSubsection>
  );
}
