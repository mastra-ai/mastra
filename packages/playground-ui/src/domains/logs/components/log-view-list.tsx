import type { Ref } from 'react';
import type { LogRecord, LogViewLine } from '../types';
import { LogViewRows } from './log-view/log-view-rows';
import type { FractionDigits } from '@/utils/date-format';

export type LogViewOrder = 'newest-first' | 'oldest-first';

export type LogViewNextPage = 'older' | 'newer';

export interface LogViewListHandle {
  scrollToLog: (logId: string) => void;
}

export interface LogViewListProps<T extends LogViewLine = LogRecord> {
  /** The lines the host loaded. While it loads the first ones, it renders `LogView.Skeleton` instead. */
  logs: T[];
  hasNextPage?: boolean;
  nextPage?: LogViewNextPage;
  logIdMap: Map<T, string>;
  featuredLogId?: string;
  onLogClick?: (log: T) => void;
  order?: LogViewOrder;
  wrap?: boolean;
  timeFractionDigits?: FractionDigits;
  /** Shows each line's time as seconds since this moment, like `4.3s`; hovering still shows the full date and time. */
  timeSince?: Date;
  /**
   * Loads the next page (e.g. the infinite query's `fetchNextPage`). The list calls it when the next end scrolls
   * into view and shows a spinner there until the promise settles. A page whose promise rejects, or resolves
   * with `isError` as `fetchNextPage` does, failed: the list asks for it again only from its Retry button, or
   * once that end scrolls out of view and back.
   */
  onFetchNextPage?: () => Promise<unknown>;
  /** Shows a button that jumps to the last line while the reader is scrolled away from it. Off by default. */
  scrollToBottom?: boolean;
  ref?: Ref<LogViewListHandle>;
}

export function LogViewList<T extends LogViewLine>(props: LogViewListProps<T>) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col px-1 pb-1">
      <LogViewRows {...props} />
    </div>
  );
}
