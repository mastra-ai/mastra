import type { CardChangeRequest, PullRequestStatus, SessionRowStatus } from '@internal/factory-contract';
import { isPullRequestSource } from '@internal/factory-contract';
import { Avatar } from '@mastra/playground-ui/components/Avatar';
import { ContextMenu } from '@mastra/playground-ui/components/ContextMenu';
import { DropdownMenu } from '@mastra/playground-ui/components/DropdownMenu';
import { DiscordIcon } from '@mastra/playground-ui/icons/DiscordIcon';
import { IconArrowRotateClockwise } from '@mastra/playground-ui/icons/central/IconArrowRotateClockwise';
import { IconLock } from '@mastra/playground-ui/icons/central/IconLock';
import { IconUser } from '@mastra/playground-ui/icons/central/IconUser';
import { IconUserDuo } from '@mastra/playground-ui/icons/central/IconUserDuo';
import { cn } from '@mastra/playground-ui/utils/cn';
import { useId, useMemo } from 'react';
import type { AnchorHTMLAttributes, ReactNode } from 'react';
import { Link } from 'react-router';
import type { Location } from 'react-router';
import {
  SessionNavRow as SharedSessionNavRow,
  SourceIcon,
  PullRequestStatusIcon,
  changeRequestStatusLabel,
  changeRequestNumberLabel,
  changeRequestReference,
  withinSessionTitleLimit,
} from '@mastra/playground-ui/domains/factory';
import type { SessionMenuKind } from '@mastra/playground-ui/domains/factory';
import type { SessionOwnerDetails, SessionSource } from '../services/sessionPresentation';
import type { SessionExternalLink } from '../services/sessionRows';
import { SessionPreviewCard } from './SessionPreviewCard';
import type { SessionPreviewDetails } from './SessionPreviewCard';
import { SessionSharingPopover } from './SessionSharingPopover';
import type { ChangeRequestProvider } from '../../factory/services/githubSubscriptions';

/**
 * Shared sidebar row for workspace/user sessions. Factory's extras on the shared playground-ui row.
 * Built on `Sidebar.NavLink`
 * so every session list (work, review, user) renders with identical density,
 * hover, and active states. Lifecycle lives on the left as an activity belt;
 * the trailing slot beside the label is left to the spinner, the merge badge
 * and the actions menu, which swap in place and collapse the slot when there is
 * nothing to show so the label gets the full row. Because that slot comes and
 * goes, the belt, the menu and the preview card anchor to the row box instead —
 * a resized or hidden anchor would drag them across the screen.
 */
export function SessionNavRow({
  name,
  label,
  runByFactory,
  level,
  title,
  url,
  externalLinks,
  source,
  owner,
  active,
  disabled,
  loading,
  status,
  preview,
  pinned = false,
  from,
  onPinChange,
  onDelete,
  onRename,
  onRegenerateTitle,
  onAnswerApproval,
  answeringApproval,
  regeneratingTitle,
  visibility,
  onVisibilityChange,
  changingVisibility,
  pullRequest,
  pullRequestStatus,
  repository,
  updatedAt,
  compact,
  subItems,
}: {
  name: string;
  /** Shown instead of the name, which stays in the accessible name: a child session's phase. */
  label?: string;
  /** The Factory owns this session, though it is listed under a person's. */
  runByFactory?: boolean;
  /** Indent level: 1 for a card's child sessions. */
  level?: number;
  /** Hover tooltip, typically the branch name. */
  title?: string;
  url: string;
  externalLinks: readonly SessionExternalLink[];
  /** Leading icon: a user session, or the source of the session's work item. */
  source?: SessionSource;
  /** Who the session belongs to: a user session leads with their avatar instead of a generic person icon. */
  owner?: SessionOwnerDetails;
  active: boolean;
  disabled: boolean;
  /** True while this row's async open is in flight — shows a spinner and blocks clicks. */
  loading?: boolean;
  status?: SessionRowStatus;
  preview?: SessionPreviewDetails;
  pinned?: boolean;
  /** Retain the board location when opening a factory workspace in this tab. */
  from?: Location;
  onPinChange: (pinned: boolean) => void;
  /** Omit on sessions the viewer does not own: the server only lets owners delete. */
  onDelete?: () => void;
  /** Saves a new title. Omitted for sessions the viewer does not own: the server only lets owners rename. */
  onRename?: (title: string) => Promise<unknown>;
  onRegenerateTitle?: () => void;
  /** Set while a followed card's phase session waits on an approval this viewer may give. */
  onAnswerApproval?: (decision: 'approve' | 'decline') => void;
  answeringApproval?: boolean;
  regeneratingTitle?: boolean;
  /** Private rows show a sharing popover; shared rows have no visibility badge. */
  visibility?: 'org' | 'private';
  /** Omitted for sessions the viewer does not own: the server only lets owners change visibility. */
  onVisibilityChange?: (visibility: 'org' | 'private') => void;
  /** Disables the visibility item while a change is in flight, so overlapping requests cannot land out of order. */
  changingVisibility?: boolean;
  /** The change request the session's card is, or links to. */
  pullRequest?: CardChangeRequest;
  pullRequestStatus?: PullRequestStatus;
  repository?: string;
  updatedAt: string;
  /** Single-line row; otherwise a second line shows its time and its change request. */
  compact: boolean;
  /** Rows nested under this one: a card's child sessions. */
  subItems?: ReactNode;
}) {
  const statusId = useId();
  const merged = pullRequestStatus === 'merged';
  const statusAt = pullRequestPlacement({ source, pullRequest, pullRequestStatus, compact, merged, loading, status });
  const statusLabel =
    (statusAt === 'icon' || statusAt === 'line') && pullRequest && pullRequestStatus
      ? [changeRequestStatusLabel(pullRequest.provider, pullRequestStatus), changeRequestNumberLabel(pullRequest)]
          .filter(Boolean)
          .join(' ')
      : undefined;
  const mergedLabel = changeRequestStatusLabel(pullRequest?.provider ?? 'github', 'merged');
  // Factory workspaces open from a board keep that board as the place to return to.
  const RowLink = useMemo(() => routerLink(from), [from]);
  const Menu = (kind: SessionMenuKind) => (kind === 'context' ? ContextMenu : DropdownMenu);

  return (
    <SharedSessionNavRow
      name={name}
      label={
        <>
          {label ?? name}
          {runByFactory ? <span className="text-muted-foreground ml-1.5">run by Factory</span> : null}
        </>
      }
      accessibleName={[runByFactory ? 'Run by Factory' : undefined, label, name].filter(Boolean).join(': ')}
      url={url}
      title={title}
      level={level}
      active={active}
      disabled={disabled}
      loading={loading}
      status={status}
      pinned={pinned}
      onPinChange={onPinChange}
      updatedAt={updatedAt}
      compact={compact}
      LinkComponent={RowLink}
      describedBy={statusLabel ? statusId : undefined}
      leading={
        source ? (
          <SessionSourceIcon
            source={source}
            owner={owner}
            provider={pullRequest?.provider}
            pullRequestStatus={statusAt === 'icon' ? pullRequestStatus : undefined}
          />
        ) : null
      }
      metaLine={
        <PullRequestReference
          pullRequest={pullRequest}
          repository={repository}
          status={statusAt === 'line' ? pullRequestStatus : undefined}
        />
      }
      linkExtras={
        statusLabel ? (
          <span id={statusId} hidden>
            {statusLabel}
          </span>
        ) : null
      }
      actions={
        visibility === 'private' ? (
          <SessionSharingPopover
            name={name}
            disabled={disabled || loading}
            onShare={onVisibilityChange ? () => onVisibilityChange('org') : undefined}
            sharing={changingVisibility}
          />
        ) : null
      }
      badge={
        statusAt === 'badge' ? (
          <span role="img" aria-label={`${mergedLabel} for ${name}`} title={mergedLabel} className="flex">
            <PullRequestStatusIcon status="merged" className="size-3!" decorative />
          </span>
        ) : undefined
      }
      rename={onRename && { onRename, clip: withinSessionTitleLimit }}
      menu={{
        onDelete,
        onAnswerApproval,
        answeringApproval,
        linkItems: kind => {
          const Items = Menu(kind);
          return externalLinks.map(link => (
            <Items.Item key={link.url} render={<a href={link.url} target="_blank" rel="noopener noreferrer" />}>
              <SourceIcon source={link.source} />
              {link.label}
            </Items.Item>
          ));
        },
        extraItems: kind => {
          const Items = Menu(kind);
          return (
            <>
              {onRegenerateTitle ? (
                <Items.Item disabled={regeneratingTitle} onClick={onRegenerateTitle}>
                  <IconArrowRotateClockwise className={cn(regeneratingTitle && 'animate-spin')} />
                  Regenerate title
                </Items.Item>
              ) : null}
              {onVisibilityChange && visibility ? (
                <Items.Item
                  disabled={changingVisibility}
                  onClick={() => onVisibilityChange(visibility === 'private' ? 'org' : 'private')}
                >
                  {visibility === 'private' ? <IconUserDuo /> : <IconLock />}
                  {visibility === 'private' ? 'Share with organization' : 'Make private'}
                </Items.Item>
              ) : null}
            </>
          );
        },
      }}
      preview={
        preview
          ? anchor => (
              <SessionPreviewCard name={name} anchor={anchor} status={status} merged={merged} details={preview} />
            )
          : undefined
      }
      subItems={subItems}
    />
  );
}

function routerLink(from: Location | undefined) {
  return function RouterSessionLink({ href, ...props }: AnchorHTMLAttributes<HTMLAnchorElement>) {
    return <Link to={href ?? ''} state={from ? { from } : undefined} {...props} />;
  };
}

type PullRequestPlacement = 'icon' | 'line' | 'badge' | undefined;

/**
 * Where a row draws its change request's state, once: the leading icon of a card that is
 * the change request, the second line of an expanded row, or a merged badge on a compact
 * row with no lifecycle left to report.
 */
function pullRequestPlacement({
  source,
  pullRequest,
  pullRequestStatus,
  compact,
  merged,
  loading,
  status,
}: {
  source?: SessionSource;
  pullRequest?: CardChangeRequest;
  pullRequestStatus?: PullRequestStatus;
  compact: boolean;
  merged?: boolean;
  loading?: boolean;
  status?: SessionRowStatus;
}): PullRequestPlacement {
  if (pullRequestStatus && source && isPullRequestSource(source)) return 'icon';
  if (pullRequestStatus && pullRequest && !compact) return 'line';
  if (merged && !loading && !status) return 'badge';
  return undefined;
}

/** The link describes the change request itself, so the line only draws it. */
function PullRequestReference({
  pullRequest,
  repository,
  status,
}: {
  pullRequest: CardChangeRequest | undefined;
  repository: string | undefined;
  /** Omitted when the leading icon already shows the change request's state. */
  status: PullRequestStatus | undefined;
}) {
  const reference = pullRequest?.number === undefined ? undefined : changeRequestReference(pullRequest, repository);
  return status || reference ? (
    <span aria-hidden className="flex items-center gap-0.5 tabular-nums">
      {status ? <PullRequestStatusIcon status={status} provider={pullRequest?.provider} decorative /> : null}
      {reference}
    </span>
  ) : null;
}

function SessionSourceIcon({
  source,
  owner,
  provider,
  pullRequestStatus,
}: {
  source: SessionSource;
  owner?: SessionOwnerDetails;
  provider: ChangeRequestProvider | undefined;
  pullRequestStatus?: PullRequestStatus;
}) {
  if (source === 'user' && owner) {
    // The row's preview card names the owner for assistive tech; here the avatar is a glance cue.
    // One line tall with the avatar centered, as the row does for its icons, so it sits on the title's line.
    return (
      <span data-source="user" title={owner.name} aria-hidden className="flex h-lh shrink-0 items-center">
        <Avatar src={owner.avatarUrl} name={owner.name} size="inline" />
      </span>
    );
  }
  if (source === 'user') {
    return <IconUser data-source="user" aria-hidden className="text-muted-foreground size-icon-sm shrink-0" />;
  }
  if (pullRequestStatus) {
    return <PullRequestStatusIcon status={pullRequestStatus} provider={provider} decorative className="size-3.5" />;
  }
  if (source === 'discord-thread') {
    return <DiscordIcon data-source={source} aria-hidden className="size-icon-sm shrink-0" />;
  }
  return <SourceIcon source={source} className="size-3.5" />;
}
