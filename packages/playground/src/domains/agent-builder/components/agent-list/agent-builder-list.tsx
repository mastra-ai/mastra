import type { StoredAgentResponse } from '@mastra/client-js';
import { Avatar } from '@mastra/playground-ui/components/Avatar';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { SkeletonText } from '@mastra/playground-ui/components/Skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@mastra/playground-ui/components/Tooltip';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { IconLock } from '@mastra/playground-ui/icons/central/IconLock';
import { Icon } from '@mastra/playground-ui/icons/Icon';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { useMemo } from 'react';
import { FavoriteButton } from './favorite-button';
import { cn } from '@/lib/utils';

export type AgentBuilderListProps = {
  agents: StoredAgentResponse[];
  search?: string;
  rowTestId?: string;
  showFavorites?: boolean;
};

export type AgentBuilderListSkeletonProps = {
  rows?: number;
  rowTestId?: string;
};

function getAvatarUrl(agent: StoredAgentResponse): string | undefined {
  const meta = agent.metadata;
  if (meta && typeof meta === 'object' && 'avatarUrl' in meta) {
    return meta.avatarUrl as string | undefined;
  }

  return undefined;
}

function getAuthorLabel(agent: StoredAgentResponse): string | undefined {
  if (agent.author) {
    return agent.author.name || agent.author.email || agent.author.id;
  }
  if (agent.authorId) return agent.authorId;
  return undefined;
}

function AuthorBadge({ agent, className }: { agent: StoredAgentResponse; className?: string }) {
  const label = getAuthorLabel(agent);
  if (!label) return null;

  const avatarUrl = agent.author?.avatarUrl;

  return (
    <div className={cn('flex min-w-0 items-center gap-1.5', className)} data-testid="agent-builder-row-author">
      <Avatar name={label} src={avatarUrl} size="sm" />
      <Txt as="span" variant="meta" tone="muted" className="truncate">
        {label}
      </Txt>
    </div>
  );
}

function PrivateVisibilityIcon() {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className="shrink-0 text-muted-foreground"
          aria-label="Private agent"
          data-testid="agent-builder-private-visibility-icon"
        >
          <Icon size="xs">
            <IconLock />
          </Icon>
        </span>
      </TooltipTrigger>
      <TooltipContent>Only visible to you</TooltipContent>
    </Tooltip>
  );
}

export function AgentBuilderList({ agents, search, rowTestId, showFavorites = true }: AgentBuilderListProps) {
  const { Link } = useLinkComponent();

  const filtered = useMemo(() => {
    const q = (search ?? '').trim().toLowerCase();
    if (!q) return agents;

    return agents.filter(a => {
      const name = a.name?.toLowerCase() ?? '';
      const description = a.description?.toLowerCase() ?? '';
      return name.includes(q) || description.includes(q);
    });
  }, [agents, search]);

  if (filtered.length === 0) {
    return (
      <div className="flex items-center-safe justify-center-safe">
        <EmptyState titleSlot="No agents match your search" descriptionSlot="Try a different name or description." />
      </div>
    );
  }

  return (
    <div className="h-full content-start divide-y divide-border overflow-y-auto rounded-xl border border-border bg-background">
      {filtered.map(agent => {
        const avatar = getAvatarUrl(agent);

        return (
          <Link
            key={agent.id}
            href={`/agent-builder/agents/${agent.id}/view`}
            className="flex items-start gap-4 px-4 py-3 hover:bg-fill-subtle md:items-center"
            data-testid={rowTestId}
          >
            <Avatar name={agent.name ?? ''} src={avatar} size="lg" />

            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <Txt as="p" variant="body" tone="ink" className="truncate">
                  {agent.name}
                </Txt>
                {agent.visibility === 'private' && <PrivateVisibilityIcon />}
              </div>
              <div className="mt-0.5 flex items-center gap-2">
                <Txt as="span" variant="caption" tone="muted" className="line-clamp-1">
                  {agent.description || 'No description'}
                </Txt>
              </div>
              <AuthorBadge agent={agent} className="mt-2 md:hidden" />
              {showFavorites && (
                <div className="mt-2 md:hidden">
                  <FavoriteButton
                    agentId={agent.id}
                    isFavorited={agent.isFavorited}
                    favoriteCount={agent.favoriteCount}
                    size="sm"
                  />
                </div>
              )}
            </div>
            <AuthorBadge agent={agent} className="hidden max-w-[12rem] shrink-0 md:flex" />
            {showFavorites && (
              <FavoriteButton
                agentId={agent.id}
                isFavorited={agent.isFavorited}
                favoriteCount={agent.favoriteCount}
                size="sm"
                className="hidden shrink-0 md:inline-flex"
              />
            )}
          </Link>
        );
      })}
    </div>
  );
}

/** One agent row while the list loads: avatar, name and description, then the author and favorites on wide screens. */
export function AgentBuilderListSkeleton({ rows = 4, rowTestId }: AgentBuilderListSkeletonProps) {
  return (
    <div
      role="status"
      aria-label="Loading agents"
      className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-background"
    >
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} aria-hidden className="flex items-center gap-4 px-4 py-3" data-testid={rowTestId}>
          <SkeletonText line="text-body" className="size-avatar-lg shrink-0 rounded-full" />
          <div className="min-w-0 flex-1">
            <SkeletonText line="text-body" className="w-48 max-w-full" />
            <SkeletonText line="text-caption mt-0.5" className="h-3 w-72 max-w-full" />
          </div>
          <div className="hidden shrink-0 items-center gap-1.5 md:flex">
            <SkeletonText className="size-avatar-sm rounded-full" />
            <SkeletonText line="text-meta" className="h-3 w-20" />
          </div>
          <div className="hidden shrink-0 md:block">
            <SkeletonText className="h-control-sm w-14" />
          </div>
        </div>
      ))}
    </div>
  );
}
