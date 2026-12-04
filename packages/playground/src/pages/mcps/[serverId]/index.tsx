import { Badge } from '@mastra/playground-ui/components/Badge';
import { PageHeader } from '@mastra/playground-ui/components/PageHeader';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { SkeletonText } from '@mastra/playground-ui/components/Skeleton';
import { useMCPServers } from '@mastra/react/hooks/mcps';
import { useParams } from 'react-router';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { McpEventDrawer } from '@/domains/mcps/components/mcp-event-drawer/mcp-event-drawer';
import { McpTaskDrawer } from '@/domains/mcps/components/mcp-task-drawer/mcp-task-drawer';
import { McpToolDrawerBody } from '@/domains/mcps/components/mcp-tool-drawer-body';
import { MCPDetail } from '@/domains/mcps/components/MCPDetail';
import { mcpServerCrumb, navCrumb } from '@/domains/navigation/crumbs';
import { ToolDrawer } from '@/domains/tools/components/tool-drawer/tool-drawer';

export const McpServerPage = () => {
  const { serverId } = useParams();
  const crumbs = [navCrumb('/mcps'), mcpServerCrumb];
  const { data: mcpServers = [], isLoading } = useMCPServers();

  const server = mcpServers.find(server => server.id === serverId);
  // MCP v2 servers speak Streamable HTTP only; servers that predate transport reporting are 1.x (SSE available).
  const hasSse = server?.transports?.includes('sse') ?? true;

  const header =
    isLoading || server ? (
      <PageHeader>
        <PageHeader.Title isLoading={isLoading}>{server?.name}</PageHeader.Title>
        <PageHeader.Meta beside>
          {server ? <Badge size="sm">v{server.version_detail.version}</Badge> : <SkeletonText className="w-10" />}
        </PageHeader.Meta>
        <PageHeader.Description isLoading={isLoading}>
          {hasSse
            ? 'This MCP server can be accessed through multiple transport methods. Choose the one that best fits your use case.'
            : 'This MCP server speaks Streamable HTTP only (protocol 2026-07-28).'}
        </PageHeader.Description>
      </PageHeader>
    ) : undefined;

  return (
    <PageLayout variant="page" breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />} header={header}>
      <MCPDetail isLoading={isLoading} server={server} />
      {serverId && (
        <>
          <ToolDrawer>
            <McpToolDrawerBody serverId={serverId} />
          </ToolDrawer>
          <McpEventDrawer serverId={serverId} />
          <McpTaskDrawer serverId={serverId} />
        </>
      )}
    </PageLayout>
  );
};
