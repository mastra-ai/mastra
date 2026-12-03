import type { Ref } from 'react';
import type { LogRecord, LogViewLine } from '../types';
import { LogViewFill } from './log-view/log-view-fill';
import { LogViewRows } from './log-view/log-view-rows';
import { SkeletonText } from '@/ds/components/Skeleton';
import type { FractionDigits } from '@/utils/date-format';

export type LogViewOrder = 'newest-first' | 'oldest-first';

export type LogViewNextPage = 'older' | 'newer';

export interface LogViewListHandle {
  scrollToLog: (logId: string) => void;
}

export interface LogViewListProps<T extends LogViewLine = LogRecord> {
  logs: T[];
  isLoading?: boolean;
  isFetchingNextPage?: boolean;
  hasNextPage?: boolean;
  nextPage?: LogViewNextPage;
  logIdMap: Map<T, string>;
  featuredLogId?: string;
  onLogClick?: (log: T) => void;
  order?: LogViewOrder;
  wrap?: boolean;
  timeFractionDigits?: FractionDigits;
  onFetchNextPage?: () => void;
  ref?: Ref<LogViewListHandle>;
}

export function LogViewList<T extends LogViewLine>({ isLoading, ...props }: LogViewListProps<T>) {
  if (isLoading) {
    return (
      <LogViewFill>
        <div role="status" aria-label="Loading logs" className="flex flex-col gap-1 px-3 py-2">
          {['w-3/4', 'w-1/2', 'w-2/3', 'w-5/6', 'w-3/5', 'w-4/5'].map(width => (
            <SkeletonText key={width} className={width} />
          ))}
        </div>
      </LogViewFill>
    );
  }
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col px-1 pb-1">
      <LogViewRows {...props} />
    </div>
  );
}
