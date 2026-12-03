import { Notice } from '@mastra/playground-ui/components/Notice';
import { Skeleton } from '@mastra/playground-ui/components/Skeleton';
import type { useLiveKitRecording } from '../hooks/use-livekit-recording';
import { LiveKitRecordingPlayer } from './livekit-recording-player';

type RecordingStateProps = Pick<
  ReturnType<typeof useLiveKitRecording>,
  'data' | 'isFetching' | 'isError' | 'dataUpdatedAt'
>;

export function LiveKitRecordingState({ data, isFetching, isError, dataUpdatedAt }: RecordingStateProps) {
  if (isFetching)
    return <Skeleton role="status" aria-label="Loading recording" className="h-13.5 w-full rounded-full" />;
  if (isError) {
    return (
      <Notice variant="destructive">
        <Notice.Message>Unable to load the call recording.</Notice.Message>
      </Notice>
    );
  }
  if (data?.status === 'ready') return <LiveKitRecordingPlayer key={dataUpdatedAt} url={data.url} />;
  return (
    <Notice variant="info">
      <Notice.Message>
        No recording is available yet. It may still be processing, or recording was not enabled for this call.
      </Notice.Message>
    </Notice>
  );
}
