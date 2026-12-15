import { ActionRow } from '@mastra/playground-ui/components/ActionRow';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { SearchInput, listSearchProps } from '@mastra/playground-ui/components/SearchInput';
import { useAgents } from '@mastra/react/hooks/agents';
import { useTools } from '@mastra/react/hooks/tools';
import { useState } from 'react';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { StudioLoadErrorState } from '@/domains/auth/components/studio-load-error-state';
import { navCrumb } from '@/domains/navigation/crumbs';
import { ToolDrawer } from '@/domains/tools/components/tool-drawer/tool-drawer';
import { ToolsPageDrawerBody } from '@/domains/tools/components/tool-drawer/tools-page-tool-drawer-body';
import { NoToolsInfo } from '@/domains/tools/components/tools-list/no-tools-info';
import { ToolsList } from '@/domains/tools/components/tools-list/tools-list';
import type { ToolsSort } from '@/domains/tools/components/tools-list/tools-list';
import { useToolDrawerParam } from '@/domains/tools/hooks/use-tool-drawer-param';

const crumbs = [navCrumb('/tools')];

export default function Tools() {
  const agentsQuery = useAgents();
  const toolsQuery = useTools();
  const { data: agentsRecord = {}, isLoading: isLoadingAgents, error: agentsError } = agentsQuery;
  const { data: tools = {}, isLoading: isLoadingTools, error: toolsError } = toolsQuery;
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<ToolsSort>();
  const { toolId: openToolId } = useToolDrawerParam();

  const isLoading = isLoadingAgents || isLoadingTools;
  const error = toolsError || agentsError;

  if (error) {
    const retry = () => {
      if (toolsError) void toolsQuery.refetch();
      if (agentsError) void agentsQuery.refetch();
    };
    return (
      <PageLayout variant="page" breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}>
        <h1 className="sr-only">Tools</h1>
        <StudioLoadErrorState
          title="Failed to load tools"
          error={error}
          resource="tools"
          onRetry={retry}
          retrying={toolsQuery.isRefetching || agentsQuery.isRefetching}
        />
      </PageLayout>
    );
  }

  if (Object.keys(tools).length === 0 && !isLoading) {
    return (
      <PageLayout variant="page" breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}>
        <h1 className="sr-only">Tools</h1>
        <NoToolsInfo />
      </PageLayout>
    );
  }

  return (
    <PageLayout
      variant="page"
      breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}
      actionRow={
        <ActionRow>
          <ActionRow.Start>
            <div className="max-w-120 flex-1">
              <SearchInput
                {...listSearchProps}
                onValueChange={setSearch}
                label="Search tools"
                placeholder="Search by name"
              />
            </div>
          </ActionRow.Start>
        </ActionRow>
      }
    >
      <h1 className="sr-only">Tools</h1>
      <ToolsList
        tools={tools}
        agents={agentsRecord}
        isLoading={isLoading}
        search={search}
        sort={sort}
        onSortChange={(direction, key) => setSort({ key, direction })}
        selectedToolId={openToolId}
      />
      <ToolDrawer>
        <ToolsPageDrawerBody />
      </ToolDrawer>
    </PageLayout>
  );
}
