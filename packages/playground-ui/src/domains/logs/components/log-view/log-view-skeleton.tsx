import { LogViewLoadingRows } from './log-view-loading-rows';
import { LogStream } from '@/ds/components/LogStream';

/** `LogView` while the host loads the first lines: the stream's header over loading lines. */
export function LogViewSkeleton() {
  return (
    <div role="status" aria-label="Loading logs" className="flex min-h-0 min-w-0 flex-1 flex-col px-1 pb-1">
      <LogStream className="flex-1">
        <LogStream.Header>
          <LogStream.HeaderCell>Time</LogStream.HeaderCell>
          <LogStream.HeaderCell>Level</LogStream.HeaderCell>
          <LogStream.HeaderCell>Message</LogStream.HeaderCell>
        </LogStream.Header>
        <LogViewLoadingRows />
      </LogStream>
    </div>
  );
}
