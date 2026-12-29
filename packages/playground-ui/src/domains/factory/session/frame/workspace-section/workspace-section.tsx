import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import { panelCardClass } from '../../thread/workspace-viewer/layout';
import { changesName } from './changes-overview';
import type { OpenableChanges, WorkspaceChangesSummary } from './changes-overview';
import { ChangesGlance, ChangesNotes } from './workspace-changes';

import { Button } from '@/ds/components/Button';
import { DiffStat } from '@/ds/components/DiffStat';
import { Skeleton } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import type { TxtProps } from '@/ds/components/Txt';
import { IconArrowRight } from '@/ds/icons/central/IconArrowRight';
import { IconBranch } from '@/ds/icons/central/IconBranch';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconChevronRightMedium } from '@/ds/icons/central/IconChevronRightMedium';
import { IconSquareBehindSquare1 } from '@/ds/icons/central/IconSquareBehindSquare1';
import { surfaceStateLayerStyle } from '@/ds/primitives/raised-surface';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';
import { cn } from '@/lib/utils';

export interface WorkspaceBranch {
  branch: string;
  baseBranch: string;
  /** The repository's slug, read out with the branch and shown when it's pointed at. */
  repository?: string;
}

/** Keeps a branch's tail readable: generated branches differ at the end, not the start. */
function MiddleTruncate({
  text,
  tail,
  variant,
  tone,
}: {
  text: string;
  tail: number;
  variant: TxtProps['variant'];
  tone: TxtProps['tone'];
}) {
  if (text.length <= tail + 4) {
    return (
      <Txt as="span" variant={variant} tone={tone} truncate className="min-w-0">
        {text}
      </Txt>
    );
  }
  return (
    <span className="flex min-w-0">
      <Txt as="span" variant={variant} tone={tone} truncate className="min-w-5">
        {text.slice(0, -tail)}
      </Txt>
      <Txt as="span" variant={variant} tone={tone} className="shrink-0">
        {text.slice(-tail)}
      </Txt>
    </span>
  );
}

/** The branch icon, which turns into a copy button when pointed at or focused. */
function BranchCopyButton({ branch }: { branch: string }) {
  const { isCopied, handleCopy } = useCopyToClipboard({ text: branch });
  return (
    <Button
      size="icon-sm"
      variant="ghost"
      tooltip={isCopied ? 'Copied' : 'Copy branch'}
      aria-label={`Copy branch ${branch}`}
      onClick={handleCopy}
      className="group/copy relative z-1 shrink-0"
    >
      {isCopied ? (
        <IconCheckmark2Medium />
      ) : (
        <span className="grid *:col-start-1 *:row-start-1">
          <span className="group-hover/copy:opacity-0 group-focus-visible/copy:opacity-0">
            <IconBranch className="size-icon-sm" />
          </span>
          <span className="opacity-0 group-hover/copy:opacity-100 group-focus-visible/copy:opacity-100">
            <IconSquareBehindSquare1 className="size-icon-sm" />
          </span>
        </span>
      )}
    </Button>
  );
}

const rowClass = 'flex min-w-0 items-center gap-1.5 rounded-[inherit]';
const cardClass = cn(panelCardClass, 'relative flex min-w-0 flex-col p-2');

const leadIcon = (
  <span className="grid size-control-sm shrink-0 place-items-center">
    <IconBranch aria-hidden tone="muted" className="size-icon-sm" />
  </span>
);
const chevron = (
  <span className="grid size-control-sm shrink-0 place-items-center">
    <IconChevronRightMedium aria-hidden tone="muted" className="size-icon-sm" />
  </span>
);

/** Stands in for the branch while the host reads the session's workspace. */
export function WorkspaceBranchSkeleton() {
  return (
    <span role="status" aria-label="Loading workspace details" className="flex min-w-0 grow items-center gap-1.5">
      <Skeleton className="h-3.5 w-1/3" />
      <IconArrowRight aria-hidden tone="muted" className="size-icon-xs shrink-0" />
      <Skeleton className="h-3 w-10" />
    </span>
  );
}

export function WorkspaceSectionSkeleton() {
  return (
    <section aria-hidden className={cardClass}>
      <div className={rowClass}>
        {leadIcon}
        <WorkspaceBranchSkeleton />
        {chevron}
      </div>
    </section>
  );
}

function BranchNames({ workspace }: { workspace: WorkspaceBranch }) {
  return (
    <>
      <MiddleTruncate text={workspace.branch} tail={12} variant="body-sm" tone="ink" />
      <IconArrowRight aria-hidden tone="muted" className="size-icon-xs shrink-0" />
      {/* Never gives way to the branch, which keeps its start and end however short it gets. */}
      <span className="flex max-w-2/5 shrink-0">
        <MiddleTruncate text={workspace.baseBranch} tail={10} variant="body-sm" tone="muted" />
      </span>
    </>
  );
}

/** What the row shows without words: the branch, where it lands and how many lines it changes. */
function WorkspaceDetails({ workspace, changes }: { workspace?: WorkspaceBranch; changes: OpenableChanges }) {
  const stats = changes.state === 'read' && changes.stats.files.length > 0 ? changes.stats : undefined;
  return (
    <>
      {workspace ? `${workspace.branch} into ${workspace.baseBranch}` : null}
      {workspace?.repository ? ` in ${workspace.repository}` : null}{' '}
      {stats?.additions !== undefined && stats.deletions !== undefined ? (
        <DiffStat additions={stats.additions} deletions={stats.deletions} />
      ) : null}
    </>
  );
}

const branchTitle = (workspace?: WorkspaceBranch) =>
  workspace && [workspace.repository, workspace.branch].filter(Boolean).join(': ');

function BranchLabel({ workspace, placeholder }: { workspace?: WorkspaceBranch; placeholder?: ReactNode }) {
  if (workspace) return <BranchNames workspace={workspace} />;
  return (
    placeholder ?? (
      <Txt as="span" variant="caption" tone="muted" truncate className="min-w-0">
        Branch details unavailable
      </Txt>
    )
  );
}

interface WorkspaceSectionProps {
  workspace?: WorkspaceBranch;
  /** Shown in place of the branch without a `workspace`; defaults to saying the branch is unavailable. */
  branchPlaceholder?: ReactNode;
  changes: WorkspaceChangesSummary;
  action?: ReactNode;
  onOpen: () => void;
  autoFocus?: boolean;
}

/**
 * The session's branch and what it changed, as one card of the session panel. The whole card opens the
 * changes, unless nothing can be read: then it says why. The branch icon copies the branch's name.
 */
export function WorkspaceSection({ changes, ...props }: WorkspaceSectionProps) {
  if (changes.state === 'unreachable') return <UnreachableWorkspace {...props} notice={changes.notice} />;
  return <OpenableWorkspace {...props} changes={changes} />;
}

function UnreachableWorkspace({
  workspace,
  branchPlaceholder,
  notice,
  action,
  autoFocus,
}: Omit<WorkspaceSectionProps, 'changes' | 'onOpen'> & { notice: ReactNode }) {
  const cardRef = useRef<HTMLElement>(null);
  // The button that opened the workspace is gone, so the card itself takes the focus back.
  useEffect(() => {
    if (autoFocus) cardRef.current?.focus();
  }, [autoFocus]);
  return (
    <section ref={cardRef} tabIndex={-1} aria-label="Workspace" className={cn(cardClass, 'outline-none')}>
      <div className={rowClass}>
        {workspace ? <BranchCopyButton branch={workspace.branch} /> : leadIcon}
        <span className={cn(rowClass, 'grow')} title={branchTitle(workspace)}>
          <BranchLabel workspace={workspace} placeholder={branchPlaceholder} />
        </span>
        {action}
        {/* Where the chevron of a card that opens would be. */}
        <Txt as="span" variant="caption" tone="muted" className="mx-2 shrink-0">
          Changes unavailable
        </Txt>
      </div>
      <div className="flex min-w-0 px-2 py-1">{notice}</div>
    </section>
  );
}

function OpenableWorkspace({
  workspace,
  branchPlaceholder,
  changes,
  action,
  onOpen,
  autoFocus,
}: Omit<WorkspaceSectionProps, 'changes'> & { changes: OpenableChanges }) {
  const detailsId = useId();
  return (
    <section aria-label="Workspace" className={cn(cardClass, surfaceStateLayerStyle)}>
      <div className={rowClass}>
        {workspace ? <BranchCopyButton branch={workspace.branch} /> : leadIcon}
        <button
          type="button"
          autoFocus={autoFocus}
          aria-label={changesName(changes)}
          aria-describedby={detailsId}
          title={branchTitle(workspace)}
          onClick={onOpen}
          // Stretched over the card, so the card is the target; what sits beside the button stays above it.
          className={cn(
            rowClass,
            'grow cursor-pointer text-left outline-none after:absolute after:inset-0 after:rounded-[inherit]',
            'focus-visible:after:outline-1 focus-visible:after:outline-border-focus focus-visible:after:outline-solid',
          )}
        >
          <BranchLabel workspace={workspace} placeholder={branchPlaceholder} />
          <span className="ml-auto flex shrink-0 pl-1">
            <ChangesGlance changes={changes} />
          </span>
        </button>
        {action ? <span className="relative z-1 flex shrink-0">{action}</span> : null}
        {chevron}
      </div>
      <ChangesNotes changes={changes} />
      <span id={detailsId} className="sr-only">
        <WorkspaceDetails workspace={workspace} changes={changes} />
      </span>
    </section>
  );
}
