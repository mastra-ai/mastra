import { Button } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { EmptyStateArt } from '@mastra/playground-ui/components/EmptyStateArt';
import { PageHeader } from '@mastra/playground-ui/components/PageHeader';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import {
  useConnectSurface,
  useDisconnectUserConnection,
  useUserConnections,
} from '@mastra/playground-ui/domains/connect';
import { IconPlusMedium } from '@mastra/playground-ui/icons/central/IconPlusMedium';

import { toast } from '@mastra/playground-ui/utils/toast';
import { useCallback, useMemo, useState } from 'react';
import { AddConnectionDialog } from './components/add-connection-dialog';
import { ConnectionsTable } from './components/connections-table';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { StudioLoadErrorState } from '@/domains/auth/components/studio-load-error-state';
import { navCrumb } from '@/domains/navigation/crumbs';

const crumbs = [navCrumb('/connections')];

const DOCS_URL = 'https://mastra.ai/docs/mastra-platform/connect/end-user-connections';

function docsLink(label: string) {
  return (
    <a href={DOCS_URL} target="_blank" rel="noreferrer" className="text-ui-md underline underline-offset-2">
      {label}
    </a>
  );
}

/**
 * End-user connections for the dev server's mounted `userConnectRoutes()`
 * surface: the project's global connections plus the connections belonging to
 * the resource key the studio session resolves to.
 */
export default function ConnectionsPage() {
  const surface = useConnectSurface();
  const connectionsQuery = useUserConnections({ enabled: surface.data?.status === 'ready' });
  const disconnect = useDisconnectUserConnection();
  const [addOpen, setAddOpen] = useState(false);

  const { mutate: disconnectMutate } = disconnect;
  const handleDisconnect = useCallback(
    (connectionId: string, displayName: string) => {
      disconnectMutate(
        { connectionId },
        {
          onSuccess: () => toast.success(`Disconnected ${displayName}`),
          onError: error => toast.error(error.message),
        },
      );
    },
    [disconnectMutate],
  );

  const connections = useMemo(() => connectionsQuery.data ?? [], [connectionsQuery.data]);
  const globalConnections = useMemo(() => connections.filter(c => c.scope === 'global'), [connections]);
  const userConnections = useMemo(() => connections.filter(c => c.scope === 'user'), [connections]);
  const surfaceData = surface.data;
  const providers = useMemo(() => (surfaceData?.status === 'ready' ? surfaceData.providers : []), [surfaceData]);
  const providersById = useMemo(() => new Map(providers.map(provider => [provider.id, provider])), [providers]);

  let content: React.ReactNode;

  if (surface.isError) {
    content = (
      <StudioLoadErrorState
        title="Failed to load connections"
        error={surface.error}
        resource="connections"
        art="connect"
        onRetry={() => void surface.refetch()}
        retrying={surface.isRefetching}
      />
    );
  } else if (surface.data?.status === 'not-mounted') {
    content = (
      <EmptyState
        variant="fill"
        layout="split"
        iconSlot={<EmptyStateArt name="connect" />}
        titleSlot="Connect routes are not mounted"
        descriptionSlot="Mount userConnectRoutes() from @mastra/connect in server.apiRoutes to let your users connect their own accounts."
        actionSlot={docsLink('Read the end-user connections docs')}
      />
    );
  } else if (surface.data?.status === 'unauthenticated') {
    content = (
      <EmptyState
        variant="fill"
        layout="split"
        iconSlot={<EmptyStateArt name="connect" />}
        titleSlot="No end-user identity"
        descriptionSlot="End-user connections need an authenticated user. Configure server.auth with mapUserToResourceId so studio sessions resolve to a resource key."
        actionSlot={docsLink('Read the end-user connections docs')}
      />
    );
  } else {
    // Probing the surface and fetching connections both render the skeleton
    // table, so the page keeps one loading state from first paint to rows.
    content = (
      <div className="mt-6 flex flex-col gap-6 pb-16">
        {connectionsQuery.isError ? (
          <StudioLoadErrorState
            title="Failed to load connections"
            error={connectionsQuery.error}
            resource="connections"
            art="connect"
            onRetry={() => void connectionsQuery.refetch()}
            retrying={connectionsQuery.isRefetching}
          />
        ) : (
          <ConnectionsTable
            globalConnections={globalConnections}
            userConnections={userConnections}
            providersById={providersById}
            // Pending, not loading: a query paused offline is pending without loading,
            // and must not read as an empty list.
            loading={surface.isPending || (surface.data?.status === 'ready' && connectionsQuery.isPending)}
            onDisconnect={handleDisconnect}
            disconnectPendingId={disconnect.isPending ? (disconnect.variables?.connectionId ?? null) : null}
          />
        )}

        {surface.data?.status === 'ready' ? (
          <AddConnectionDialog providers={providers} open={addOpen} onOpenChange={setAddOpen} />
        ) : null}
      </div>
    );
  }

  return (
    <PageLayout
      variant="page"
      breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}
      header={
        <PageHeader>
          <PageHeader.Title>Connections</PageHeader.Title>
          {surface.data?.status === 'ready' ? (
            <PageHeader.Action>
              <Button icon={<IconPlusMedium />} variant="primary" size="sm" onClick={() => setAddOpen(true)}>
                Add connection
              </Button>
            </PageHeader.Action>
          ) : null}
        </PageHeader>
      }
    >
      {content}
    </PageLayout>
  );
}
