import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { LogViewLine } from '../../types';
import type { LogViewListProps } from '../log-view-list';
import { LogViewPageEdge, LogViewPageError, LogViewPageLoading } from './log-view-page-edge';
import { LogViewRow } from './log-view-row';
import { Button } from '@/ds/components/Button';
import { useDataListKeyboard } from '@/ds/components/DataList';
import { LogStream } from '@/ds/components/LogStream';
import { Txt } from '@/ds/components/Txt';
import { IconArrowDown } from '@/ds/icons/central/IconArrowDown';

const ROW_HEIGHT = 24;
const OVERSCAN = 8;

/** Whether a settled page load failed: React Query's `fetchNextPage` resolves with `isError` instead of rejecting. */
function reportsError(result: unknown): boolean {
  return typeof result === 'object' && result !== null && 'isError' in result && result.isError === true;
}

/** Whether the element is scrolled to within a row of its bottom. */
function isAtBottom(element: HTMLElement): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= ROW_HEIGHT;
}

/** Loads a page and says whether it failed, whether `load` throws, rejects or resolves with `isError`. */
async function pageFailedToLoad(load: () => Promise<unknown>): Promise<boolean> {
  try {
    return reportsError(await load());
  } catch {
    return true;
  }
}

export type LogViewRowsProps<T extends LogViewLine> = LogViewListProps<T>;

export function LogViewRows<T extends LogViewLine>({
  logs,
  hasNextPage,
  nextPage = 'older',
  logIdMap,
  featuredLogId,
  onLogClick,
  order = 'newest-first',
  wrap = true,
  timeFractionDigits,
  timeSince,
  onFetchNextPage,
  scrollToBottom = false,
  ref,
}: LogViewRowsProps<T>) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const isOldestFirst = order === 'oldest-first';
  const pagesAbove = isOldestFirst === (nextPage === 'older');
  const startAtEnd = isOldestFirst && nextPage === 'older';

  const virtualizer = useVirtualizer({
    count: logs.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    getItemKey: index => {
      const log = logs[index];
      return (log && logIdMap.get(log)) ?? index;
    },
    overscan: OVERSCAN,
    anchorTo: startAtEnd ? 'end' : 'start',
    followOnAppend: startAtEnd,
    initialOffset: startAtEnd ? () => logs.length * ROW_HEIGHT : 0,
  });

  const { getRowProps } = useDataListKeyboard({
    count: logs.length,
    containerRef: scrollRef,
    onNavigate: index => virtualizer.scrollToIndex(index),
  });

  useImperativeHandle(ref, () => ({
    scrollToLog: logId => {
      const index = logs.findIndex(log => logIdMap.get(log) === logId);
      if (index >= 0) virtualizer.scrollToIndex(index, { align: 'center' });
    },
  }));

  const [awayFromBottom, setAwayFromBottom] = useState(false);
  // Rechecked when lines arrive or the list resizes, since both can move the bottom without a scroll event.
  useEffect(() => {
    const element = scrollRef.current;
    if (!scrollToBottom || !element) return;
    const update = () => setAwayFromBottom(!isAtBottom(element));
    update();
    element.addEventListener('scroll', update, { passive: true });
    const resized = new ResizeObserver(update);
    resized.observe(element);
    return () => {
      element.removeEventListener('scroll', update);
      resized.disconnect();
    };
  }, [scrollToBottom, logs.length]);

  const [isFetchingNextPage, setFetchingNextPage] = useState(false);
  // After a failed page the edge waits for the reader (Retry, or scrolling away and back) instead of
  // asking again on its own while it stays in view.
  const [pageFailed, setPageFailed] = useState(false);
  const loadNextPage = async () => {
    if (!hasNextPage || isFetchingNextPage || !onFetchNextPage) return;
    setFetchingNextPage(true);
    setPageFailed(false);
    setPageFailed(await pageFailedToLoad(onFetchNextPage));
    setFetchingNextPage(false);
  };

  const virtualItems = virtualizer.getVirtualItems();
  const paddingTop = virtualItems[0]?.start ?? 0;
  const paddingBottom = Math.max(0, virtualizer.getTotalSize() - (virtualItems.at(-1)?.end ?? 0));
  const pageName = nextPage === 'older' ? 'older logs' : 'newer logs';
  const pageEdge = hasNextPage && (
    <LogViewPageEdge
      onVisible={() => {
        if (!pageFailed) void loadNextPage();
      }}
      onHidden={() => setPageFailed(false)}
    >
      {isFetchingNextPage && <LogViewPageLoading label={`Loading ${pageName}`} />}
      {pageFailed && <LogViewPageError label={`Couldn't load ${pageName}`} onRetry={() => void loadNextPage()} />}
    </LogViewPageEdge>
  );

  const stream = (
    <LogStream
      scrollRef={scrollRef}
      wrap={wrap}
      fractionDigits={timeFractionDigits}
      since={timeSince}
      className="flex-1"
    >
      <LogStream.Header>
        <LogStream.HeaderCell>Time</LogStream.HeaderCell>
        <LogStream.HeaderCell>Level</LogStream.HeaderCell>
        <LogStream.HeaderCell>Message</LogStream.HeaderCell>
      </LogStream.Header>
      {logs.length === 0 && (
        <div className="col-span-full px-3 py-2">
          <Txt variant="body-sm" tone="muted">
            No logs match your search
          </Txt>
        </div>
      )}
      {pagesAbove && pageEdge}
      <LogStream.Spacer height={paddingTop} />
      {virtualItems.map(item => {
        const log = logs[item.index];
        const id = log && logIdMap.get(log);
        if (!log || !id) return null;
        return (
          <LogViewRow
            key={id}
            log={log}
            index={item.index}
            featured={id === featuredLogId}
            wrap={wrap}
            timeFractionDigits={timeFractionDigits}
            timeSince={timeSince}
            measureRef={virtualizer.measureElement}
            keyboardProps={getRowProps(item.index)}
            onLogClick={onLogClick}
          />
        );
      })}
      <LogStream.Spacer height={paddingBottom} />
      {!pagesAbove && pageEdge}
    </LogStream>
  );

  if (!scrollToBottom) return stream;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {stream}
      {awayFromBottom && logs.length > 0 && (
        <Button
          size="icon-md"
          tooltip="Scroll to bottom"
          className="absolute right-4 bottom-4"
          onClick={() => virtualizer.scrollToIndex(logs.length - 1, { align: 'end' })}
        >
          <IconArrowDown />
        </Button>
      )}
    </div>
  );
}
