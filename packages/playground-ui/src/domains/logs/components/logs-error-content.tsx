import { isObservabilityUnavailableError, isUnsupportedObservabilityOperationError } from '@mastra/react/hooks/query';
import { EmptyState } from '@/ds/components/EmptyState';
import { EmptyStateArt } from '@/ds/components/EmptyStateArt';
import { LoadErrorState } from '@/ds/components/LoadErrorState';
import type { LoadErrorStateProps } from '@/ds/components/LoadErrorState';

export type LogsErrorContentProps = Omit<LoadErrorStateProps, 'art' | 'variant'>;

/**
 * The logs page when its logs failed to load: says so when the observability storage can't list logs,
 * and otherwise why the request failed.
 */
export function LogsErrorContent(props: LogsErrorContentProps) {
  if (isObservabilityUnavailableError(props.error)) {
    return (
      <EmptyState
        variant="fill"
        layout="split"
        iconSlot={<EmptyStateArt name="logs" />}
        titleSlot="Observability storage is not available"
        descriptionSlot="The observability storage domain is disabled or not configured. Enable it in your storage configuration to view logs in Studio."
      />
    );
  }
  if (isUnsupportedObservabilityOperationError(props.error, 'logs')) {
    return (
      <EmptyState
        variant="fill"
        layout="split"
        iconSlot={<EmptyStateArt name="logs" />}
        titleSlot="Logs are not available with your current storage"
        descriptionSlot="The configured observability storage provider does not support listing logs. Switch to a storage provider with logs support to view runtime logs in Studio."
      />
    );
  }
  return <LoadErrorState art="logs" {...props} />;
}
