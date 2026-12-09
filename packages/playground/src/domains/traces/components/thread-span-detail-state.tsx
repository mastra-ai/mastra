import {
  SpanDataPanelError,
  SpanDataPanelNotFound,
  SpanDataPanelSkeleton,
} from '@mastra/playground-ui/domains/traces/components/span-data-panel';
import { is404NotFoundError } from '@mastra/react/hooks/query';
import { useThreadSpanDetail } from '../hooks/use-thread-span-detail';
import { StudioSessionExpired } from '@/domains/auth/components/studio-session-expired';

/** Where the open span's tabs go before its record lands: loading, failed, or unknown to the store. */
export function ThreadSpanDetailState() {
  const { isLoading, error } = useThreadSpanDetail();
  if (isLoading) return <SpanDataPanelSkeleton />;
  if (error && !is404NotFoundError(error))
    return <SpanDataPanelError sessionExpired={<StudioSessionExpired />} error={error} />;
  return <SpanDataPanelNotFound />;
}
