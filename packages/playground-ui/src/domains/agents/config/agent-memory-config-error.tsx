import { useState } from 'react';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';

export interface AgentMemoryConfigErrorProps {
  /** Loads the configuration again. The button spins until the returned promise settles. */
  onRetry: () => Promise<unknown>;
}

/** The memory settings failed to load; the user can try again. */
export function AgentMemoryConfigError({ onRetry }: AgentMemoryConfigErrorProps) {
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
    <div role="alert" className="flex flex-col items-start gap-2">
      <Txt variant="caption" tone="muted">
        Unable to load memory configuration
      </Txt>
      <Button size="sm" loading={retrying} onClick={() => void retry()}>
        Retry
      </Button>
    </div>
  );
}
