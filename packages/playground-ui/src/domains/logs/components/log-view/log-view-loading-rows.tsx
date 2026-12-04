import { LogStream } from '@/ds/components/LogStream';
import { Skeleton } from '@/ds/components/Skeleton';
import { cn } from '@/lib/utils';

const MESSAGE_WIDTHS = ['w-3/4', 'w-1/2', 'w-2/3', 'w-5/6', 'w-3/5', 'w-4/5'] as const;

function Bar({ className }: { className: string }) {
  return (
    <span className="flex h-5 items-center">
      <Skeleton className={cn('h-3.5', className)} />
    </span>
  );
}

/** Log lines while they load: time, level and message bars in the stream's own columns. Decorative; the host names the status. */
export function LogViewLoadingRows({ rows = 10 }: { rows?: number }) {
  return (
    <>
      {Array.from({ length: rows }, (_, index) => (
        <LogStream.Row key={index} aria-hidden>
          <Bar className="w-20" />
          <Bar className="w-10" />
          <Bar className={MESSAGE_WIDTHS[index % MESSAGE_WIDTHS.length] ?? 'w-2/3'} />
        </LogStream.Row>
      ))}
    </>
  );
}
