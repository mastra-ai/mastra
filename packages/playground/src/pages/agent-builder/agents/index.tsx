import type { ListStoredAgentsParams } from '@mastra/client-js';
import { ActionRow } from '@mastra/playground-ui/components/ActionRow';
import { Button } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { EmptyStateArt } from '@mastra/playground-ui/components/EmptyStateArt';
import { PageHeader } from '@mastra/playground-ui/components/PageHeader';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { SearchInput, listSearchProps } from '@mastra/playground-ui/components/SearchInput';
import { AgentIcon } from '@mastra/playground-ui/icons/AgentIcon';
import { IconPlusMedium } from '@mastra/playground-ui/icons/central/IconPlusMedium';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { useStoredAgents } from '@mastra/react/hooks/agents';
import { useCurrentUser } from '@mastra/react/hooks/auth';

import { useMemo, useState } from 'react';
import {
  AgentBuilderList,
  AgentBuilderListSkeleton,
} from '@/domains/agent-builder/components/agent-list/agent-builder-list';
import { useAgentBuilderAllowedModels } from '@/domains/agent-builder/hooks/use-agent-builder-allowed-models';
import { useBuilderAgentAccess } from '@/domains/agent-builder/hooks/use-builder-agent-access';
import { StudioLoadErrorState } from '@/domains/auth/components/studio-load-error-state';

export default function AgentBuilderAgentsPage() {
  const { data: currentUser, isLoading: isCurrentUserLoading } = useCurrentUser();
  const { canWrite, canUseFavorites } = useBuilderAgentAccess();
  const [search, setSearch] = useState('');
  // Prefetch and seed the ['builder-available-models'] cache (return value
  // ignored) from the agent list — the entry point users pass through before
  // creating/opening an agent — so the model picker is already warm by the time
  // the create/edit page mounts instead of paying the cold gateway fetch then.
  useAgentBuilderAllowedModels({ enabled: canWrite });
  const { Link: FrameworkLink } = useLinkComponent();

  const listParams = useMemo<ListStoredAgentsParams>(() => {
    const params: ListStoredAgentsParams = {};
    if (currentUser?.id) {
      params.authorId = currentUser.id;
    }
    return params;
  }, [currentUser?.id]);

  const { data, isLoading, error, refetch, isRefetching } = useStoredAgents({
    ...listParams,
    queryOptions: { enabled: !isCurrentUserLoading },
  });
  const agents = data?.agents ?? [];

  const body = (() => {
    if (isCurrentUserLoading || isLoading) {
      return <AgentBuilderListSkeleton />;
    }

    if (error) {
      return (
        <StudioLoadErrorState
          title="Failed to load agents"
          error={error}
          resource="agents"
          art="agents"
          onRetry={() => void refetch()}
          retrying={isRefetching}
        />
      );
    }

    if (agents.length === 0) {
      return (
        <EmptyState
          variant="fill"
          layout="split"
          iconSlot={<EmptyStateArt name="agents" />}
          titleSlot="No agents yet"
          descriptionSlot="Start building your first agent with the Agent Builder."
          actionSlot={
            canWrite ? (
              <Button
                render={<FrameworkLink href="/agent-builder/agents/create" />}
                variant="primary"
                icon={<IconPlusMedium />}
              >
                Create an agent
              </Button>
            ) : undefined
          }
        />
      );
    }

    return <AgentBuilderList agents={agents} search={search} showFavorites={canUseFavorites} />;
  })();

  return (
    <PageLayout
      variant="page"
      actionRow={
        <>
          <ActionRow align="start">
            <ActionRow.Start>
              <PageHeader>
                <PageHeader.Title>
                  <AgentIcon /> My agents
                </PageHeader.Title>
                <PageHeader.Description>Agents you've created.</PageHeader.Description>
              </PageHeader>
            </ActionRow.Start>
            {agents.length > 0 && canWrite && (
              <ActionRow.End>
                <Button
                  render={<FrameworkLink href="/agent-builder/agents/create" />}
                  variant="primary"
                  icon={<IconPlusMedium />}
                >
                  New agent
                </Button>
              </ActionRow.End>
            )}
          </ActionRow>
          <ActionRow>
            <ActionRow.Start>
              <div className="max-w-120 flex-1">
                <SearchInput
                  {...listSearchProps}
                  onValueChange={setSearch}
                  label="Search agents"
                  placeholder="Search by name or description"
                />
              </div>
            </ActionRow.Start>
          </ActionRow>
        </>
      }
    >
      {body}
    </PageLayout>
  );
}
