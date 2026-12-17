import { useBoardCatalog } from '@mastra/react/hooks/factory';
import { InlineCode } from '@mastra/playground-ui/components/InlineCode';
import { FactorySettingsHostContext, ToolsSection } from '@mastra/playground-ui/domains/factory';
import type { FactorySettingsTools, SettingsToolConnections } from '@mastra/playground-ui/domains/factory';

import { useConnectToolListQuery, useConnectToolsQuery } from '../../../../hooks/useConnectTools';
import { useFactoryAuth } from '../../../../hooks/useFactoryAuth';
import { useToolCatalogState } from '../../../../hooks/useToolCatalog';
import { connectToolsOffReason, platformProjectConnectUrl } from '../../factory/services/platformConnect';
import type { ConnectToolsSetupMissing } from '../../factory/services/platformConnect';

const DEFAULT_DESCRIPTION =
  "Sessions can use the Mastra Connect tools of every connection attached to this Factory's Platform project. They run without asking for approval. Tools named for deleting or archiving, and GitHub and GitLab tools, are left out.";
const CUSTOM_DESCRIPTION =
  "The connections attached to this Factory's Platform project. This Factory's tools option decides which of their Mastra Connect tools sessions get.";

export function ConnectToolsSection({ factoryId }: { factoryId?: string }) {
  const tools = useFactoryConnectTools(factoryId);
  return (
    <FactorySettingsHostContext.Provider value={{ tools }}>
      <ToolsSection />
    </FactorySettingsHostContext.Provider>
  );
}

function useFactoryConnectTools(factoryId: string | undefined): FactorySettingsTools {
  const query = useConnectToolsQuery();
  const catalog = useToolCatalogState();
  const boards = useBoardCatalog(factoryId).data;
  const toolList = useConnectToolListQuery();
  const auth = useFactoryAuth();
  const offReason = query.isError ? connectToolsOffReason(query.error) : undefined;
  const custom = query.data?.toolsSource === 'custom';

  const connections: SettingsToolConnections = query.isPending
    ? { status: 'pending' }
    : offReason
      ? { status: 'off', message: <ConnectToolsOffMessage reason={offReason} /> }
      : query.isError
        ? { status: 'error', onRetry: () => void query.refetch() }
        : { status: 'success', connections: query.data.connections };

  return {
    title: 'Mastra Connect tools',
    description: custom ? CUSTOM_DESCRIPTION : DEFAULT_DESCRIPTION,
    notice: custom ? (
      <>
        This Factory sets its session tools in code, with the <InlineCode>tools</InlineCode> option. These connections
        are used only if that code includes them, and it may narrow their tools.
      </>
    ) : undefined,
    connections,
    toolList: {
      status: toolList.isPending ? 'pending' : toolList.isError ? 'error' : 'success',
      tools: toolList.data?.tools,
      otherLabel: toolList.data?.toolsSource === 'custom' ? 'Other tools from code' : 'Other tools',
      errorMessage: toolList.error instanceof Error ? toolList.error.message : undefined,
      onRetry: () => void toolList.refetch(),
    },
    manageHref: platformProjectConnectUrl(query.data?.projectId ?? '', auth.data?.user?.organizationId),
    catalog: {
      state: catalog,
      boards: boards?.map(board => ({
        name: board.name ?? board.title,
        phases: board.phases.map(phase => ({
          name: phase.name ?? phase.title,
          tools: phase.tools,
          exitTool: typeof phase.exitTool === 'string' ? { id: phase.exitTool } : phase.exitTool,
        })),
      })),
    },
  };
}

function ConnectToolsOffMessage({ reason }: { reason: ConnectToolsSetupMissing | 'unknown' }) {
  if (reason === 'no_credentials') {
    return (
      <>
        Mastra Connect tools are off: this Factory has no Mastra Platform credentials. Set{' '}
        <InlineCode>MASTRA_PLATFORM_SECRET_KEY</InlineCode> or <InlineCode>MASTRA_PLATFORM_ACCESS_TOKEN</InlineCode>.
      </>
    );
  }
  if (reason === 'no_project_id') {
    return (
      <>
        Mastra Connect tools are off: this Factory has Platform credentials but no{' '}
        <InlineCode>MASTRA_PROJECT_ID</InlineCode>.
      </>
    );
  }
  // Servers that predate the reason also answered "off" for a custom `tools` option.
  return (
    <>
      Mastra Connect tools are off: this Factory sets a custom <InlineCode>tools</InlineCode> option or is missing
      Platform credentials or <InlineCode>MASTRA_PROJECT_ID</InlineCode>.
    </>
  );
}
