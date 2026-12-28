import type { WorkspaceChange } from '@mastra/client-js';
import { useState } from 'react';
import { CHANGE_TILES_LIMIT, additionShare, conflictCount, overviewOrder, splitPath } from './changes-overview';
import type { WorkspaceChangesSummary } from './changes-overview';
import { DiffStat } from '@/ds/components/DiffStat';
import { Skeleton } from '@/ds/components/Skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt';
import { IconExclamationTriangle } from '@/ds/icons/central/IconExclamationTriangle';
import { pluralize } from '@/lib/string';
import { cn } from '@/lib/utils';

const conflictIcon = <IconExclamationTriangle aria-hidden tone="destructive" className="size-icon-xs shrink-0" />;

function TileDetails({ change }: { change: WorkspaceChange }) {
  const { name, directory } = splitPath(change.path);
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="flex min-w-0 items-center gap-1.5">
        {change.status === 'conflicted' ? conflictIcon : null}
        <Txt as="span" variant="column" tone="ink" truncate className="min-w-0">
          {name}
        </Txt>
        {change.additions !== undefined && change.deletions !== undefined ? (
          <span className="ml-auto shrink-0 pl-3">
            <Txt as="span" variant="caption">
              <DiffStat additions={change.additions} deletions={change.deletions} />
            </Txt>
          </span>
        ) : null}
      </span>
      {directory ? (
        <Txt as="span" variant="meta" tone="muted" truncate>
          {directory}
        </Txt>
      ) : null}
    </span>
  );
}

const tileClass = 'flex size-2.75 shrink-0 overflow-hidden rounded-[3px]';

function Tile({ change }: { change: WorkspaceChange }) {
  if (change.status === 'conflicted') {
    return <span className={cn(tileClass, 'outline-[1.5px] outline-offset-[-1.5px] outline-destructive-foreground')} />;
  }
  const share = additionShare(change);
  if (share === undefined) return <span className={cn(tileClass, 'bg-muted-foreground')} />;
  return (
    <span className={tileClass}>
      <span className="bg-success-indicator" style={{ width: `${share * 100}%` }} />
      <span className="grow bg-destructive-foreground" />
    </span>
  );
}

/** One tile per changed file, split between added and removed lines; pointing at one names it. */
function ChangeTiles({ files }: { files: readonly WorkspaceChange[] }) {
  const [pointed, setPointed] = useState<WorkspaceChange>();
  const hidden = files.length - CHANGE_TILES_LIMIT;
  return (
    <span aria-hidden className="flex shrink-0 items-center gap-1.5">
      <Tooltip trackCursorAxis="x">
        <TooltipTrigger
          delay={0}
          closeDelay={0}
          render={
            // Above the button's stretched hit area, so a tile can be pointed at.
            <span className="relative z-1 flex" onPointerLeave={() => setPointed(undefined)} />
          }
        >
          {files.slice(0, CHANGE_TILES_LIMIT).map(change => (
            // Padded instead of gapped: the pointer crosses from tile to tile without a dead spot between.
            <span
              key={change.path}
              data-path={change.path}
              onPointerEnter={() => setPointed(change)}
              className={cn(
                'px-px py-2 motion-safe:transition-opacity motion-safe:duration-100',
                pointed && pointed !== change && 'opacity-40',
              )}
            >
              <Tile change={change} />
            </span>
          ))}
        </TooltipTrigger>
        {pointed ? (
          <TooltipContent side="top" sideOffset={4} className="max-w-72">
            <TileDetails change={pointed} />
          </TooltipContent>
        ) : null}
      </Tooltip>
      {hidden > 0 ? (
        <Txt as="span" variant="caption" tone="muted" numeric>
          +{hidden}
        </Txt>
      ) : null}
    </span>
  );
}

/** What a branch changed, at the end of its row. */
export function ChangesGlance({ changes }: { changes: WorkspaceChangesSummary }) {
  if (changes.state === 'loading') return <Skeleton aria-hidden className="h-2.75 w-13 shrink-0" />;
  if (changes.state === 'read' && changes.stats.files.length > 0) {
    return <ChangeTiles files={overviewOrder(changes.stats.files)} />;
  }
  const label = { unread: 'Show changes', failed: 'Changes unavailable', read: 'No changes' }[changes.state];
  // With repositories left unread, "No changes" would claim more than is known; the notes below say what is.
  if (changes.state === 'read' && changes.stats.repositories?.unreadable) return null;
  return (
    <Txt as="span" variant="caption" tone="muted" className="shrink-0">
      {label}
    </Txt>
  );
}

/** What needs attention in the changes: conflicts, and the repositories they span. Nothing for most branches. */
export function ChangesNotes({ changes }: { changes: WorkspaceChangesSummary }) {
  if (changes.state !== 'read') return null;
  const { files, repositories } = changes.stats;
  const conflicts = conflictCount(files);
  if (conflicts === 0 && !repositories) return null;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 px-2 pb-1">
      {conflicts > 0 ? (
        <span className="flex items-center gap-1.5">
          {conflictIcon}
          <Txt as="span" variant="caption" tone="destructive">
            {pluralize(conflicts, 'conflict')}
          </Txt>
        </span>
      ) : null}
      {repositories ? (
        <Txt as="span" variant="caption" tone="muted">
          {repositories.changed} of {repositories.total} repos
        </Txt>
      ) : null}
      {repositories && repositories.unreadable > 0 ? (
        <span className="flex items-center gap-1.5">
          <IconExclamationTriangle aria-hidden tone="warning" className="size-icon-xs shrink-0" />
          <Txt as="span" variant="caption" tone="warning">
            {repositories.unreadable} unreadable
          </Txt>
        </span>
      ) : null}
    </span>
  );
}
