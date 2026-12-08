import { useState } from 'react';
import { Button } from '../../../ds/components/Button';
import { Txt } from '../../../ds/components/Txt';

export interface MemoryStudioPanelErrorProps {
  /** Loads the panel data again. The button spins until the returned promise settles. */
  onRetry: () => Promise<unknown>;
}

/** The observational memory panel failed to load its data; the user can try again. */
export function MemoryStudioPanelError({ onRetry }: MemoryStudioPanelErrorProps) {
  const [retrying, setRetrying] = useState(false);

  const retry = async () => {
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div role="alert" className="flex flex-1 flex-col items-start gap-2 p-4">
      <Txt variant="caption" tone="muted">
        Unable to load observational memory
      </Txt>
      <Button size="sm" loading={retrying} onClick={() => void retry()}>
        Retry
      </Button>
    </div>
  );
}
