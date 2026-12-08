import { useState } from 'react';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';

export interface ObservationalMemoryErrorProps {
  /** Loads observational memory again. The button spins until the returned promise settles. */
  onRetry: () => Promise<unknown>;
}

/** Observational memory failed to load; the user can try again. */
export function ObservationalMemoryError({ onRetry }: ObservationalMemoryErrorProps) {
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
    <div role="alert" className="flex flex-col items-start gap-2 p-4">
      <Txt variant="caption" tone="muted">
        Unable to load observational memory
      </Txt>
      <Button size="sm" loading={retrying} onClick={() => void retry()}>
        Retry
      </Button>
    </div>
  );
}
