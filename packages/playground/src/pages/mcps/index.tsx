import { ActionRow } from '@mastra/playground-ui/components/ActionRow';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { SearchInput, listSearchProps } from '@mastra/playground-ui/components/SearchInput';
import { useMCPServers } from '@mastra/react/hooks/mcps';
import { useState } from 'react';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { StudioLoadErrorState } from '@/domains/auth/components/studio-load-error-state';
import { BuiltinMcpServerSection } from '@/domains/mcps/components/builtin-mcp-server/builtin-mcp-server-card';
import { McpServersList } from '@/domains/mcps/components/mcps-list/mcps-list';
import type { McpServersSort } from '@/domains/mcps/components/mcps-list/mcps-list';
import { NoMCPServersInfo } from '@/domains/mcps/components/mcps-list/no-mcp-servers-info';
import { navCrumb } from '@/domains/navigation/crumbs';

const crumbs = [navCrumb('/mcps')];

const MCPs = () => {
  const { data: mcpServers = [], isLoading, error, refetch, isRefetching } = useMCPServers();
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<McpServersSort>();

  if (error) {
    return (
      <PageLayout variant="page" breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}>
        <h1 className="sr-only">MCP Servers</h1>
        <StudioLoadErrorState
          title="Failed to load MCP servers"
          error={error}
          resource="MCP servers"
          onRetry={() => void refetch()}
          retrying={isRefetching}
        />
      </PageLayout>
    );
  }

  if (mcpServers.length === 0 && !isLoading) {
    return (
      <PageLayout variant="page" breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}>
        <h1 className="sr-only">MCP Servers</h1>
        <div className="flex flex-col gap-6">
          <BuiltinMcpServerSection />
          <NoMCPServersInfo />
        </div>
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
                label="Search MCP servers"
                placeholder="Search by name"
              />
            </div>
          </ActionRow.Start>
        </ActionRow>
      }
    >
      <h1 className="sr-only">MCP Servers</h1>
      <div className="flex flex-col gap-6">
        <BuiltinMcpServerSection />
        <McpServersList
          mcpServers={mcpServers}
          isLoading={isLoading}
          search={search}
          sort={sort}
          onSortChange={(direction, key) => setSort({ key, direction })}
        />
      </div>
    </PageLayout>
  );
};

export default MCPs;
