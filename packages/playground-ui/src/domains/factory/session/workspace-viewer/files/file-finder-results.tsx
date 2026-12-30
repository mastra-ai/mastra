import type { WorkspaceChange } from '@mastra/client-js';
import type { ReactNode } from 'react';

import { SkeletonRows } from '../../../board/skeleton-rows';
import { Centered, CenteredNote } from '../centered';
import { LineCounts } from '../changes/change-counts';
import type { UnavailableRenderer } from '../unavailable-renderer';
import { FileMark } from './file-mark';
import type { FileFinder } from './use-file-finder';
import { ScrollArea } from '@/ds/components/ScrollArea';
import { Skeleton } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

/** `matched` indexes the whole path; `text` starts at `from` in it. */
function Marked({ text, from, matched }: { text: string; from: number; matched: readonly number[] }) {
  const parts: ReactNode[] = [];
  let start = 0;
  for (const at of matched) {
    const i = at - from;
    if (i < 0 || i >= text.length) continue;
    if (i > start) parts.push(text.slice(start, i));
    parts.push(
      <mark key={i} className="bg-transparent font-semibold text-foreground">
        {text[i]}
      </mark>,
    );
    start = i + 1;
  }
  parts.push(text.slice(start));
  return parts;
}

function scrollIntoNearest(option: HTMLElement | null) {
  option?.scrollIntoView({ block: 'nearest' });
}

interface FileFinderResultsProps {
  finder: FileFinder;
  changes: ReadonlyMap<string, WorkspaceChange>;
  unavailable: UnavailableRenderer;
}

const resultRowClass = 'flex h-7 w-full min-w-0 shrink-0 items-center gap-1.5 rounded-sm px-1';

export function FileFinderResults({ finder, changes, unavailable }: FileFinderResultsProps) {
  const { index, found, active, setActive } = finder;
  if (index.status === 'failed') return <CenteredNote tone="destructive">{index.message}</CenteredNote>;
  if (index.status !== 'ready' || (index.refreshing && found.total === 0)) {
    return (
      <SkeletonRows label="Indexing files" rows={8} className="gap-0 p-1.5">
        <div aria-hidden className={resultRowClass}>
          <Skeleton className="size-icon-sm shrink-0" />
          <Skeleton className="h-3 w-1/2" />
        </div>
      </SkeletonRows>
    );
  }
  const { available, reason, truncated, paths } = index.value;
  if (!available) return <Centered>{unavailable(reason)}</Centered>;
  if (found.total === 0) {
    const term = finder.searched.trim();
    return (
      <CenteredNote>
        {truncated
          ? `No match for “${term}” among ${paths.length.toLocaleString()} indexed files; the rest of this workspace isn't indexed.`
          : `No files match “${term}”`}
      </CenteredNote>
    );
  }

  const notices = [
    ...(found.total > found.matches.length
      ? [`Showing ${found.matches.length} of ${found.total.toLocaleString()}. Keep typing to narrow.`]
      : []),
    ...(truncated
      ? [`Searching ${paths.length.toLocaleString()} files; the rest of this workspace isn't indexed.`]
      : []),
  ];
  return (
    <>
      <ScrollArea className="min-h-0 flex-1">
        <div id={finder.listboxId} role="listbox" aria-label="Files found" className="flex flex-col p-1.5">
          {found.matches.map(({ path, matched }, at) => {
            const nameStart = path.lastIndexOf('/') + 1;
            const change = changes.get(path);
            return (
              <button
                key={path}
                ref={at === active ? scrollIntoNearest : undefined}
                id={finder.optionId(at)}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={at === active}
                title={path}
                className={cn(
                  resultRowClass,
                  'cursor-pointer text-left text-caption',
                  at === active && 'bg-fill-hover',
                )}
                onMouseDown={event => event.preventDefault()}
                onPointerMove={() => {
                  if (at !== active) setActive(at);
                }}
                onClick={() => finder.open(path)}
              >
                <span className="flex shrink-0 items-center [&>svg]:size-icon-sm">
                  <FileMark path={path} status={change?.status} />
                </span>
                <span className="max-w-full shrink-0 truncate text-muted-foreground">
                  <Marked text={path.slice(nameStart)} from={nameStart} matched={matched} />
                </span>
                <span className="min-w-0 flex-1 truncate text-subtle-foreground">
                  <Marked text={path.slice(0, Math.max(0, nameStart - 1))} from={0} matched={matched} />
                </span>
                {change ? <LineCounts additions={change.additions} deletions={change.deletions} /> : null}
              </button>
            );
          })}
        </div>
      </ScrollArea>
      {notices.length > 0 ? (
        <div className="border-t border-border px-3 py-2">
          <Txt variant="caption" tone="faint">
            {notices.join(' ')}
          </Txt>
        </div>
      ) : null}
    </>
  );
}
