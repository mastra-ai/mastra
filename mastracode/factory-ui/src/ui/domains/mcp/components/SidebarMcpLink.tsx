import { Sidebar } from '@mastra/playground-ui/components/Sidebar';
import { IconPlugin1 } from '@mastra/playground-ui/icons/central/IconPlugin1';
import { NavLink, useLocation, useParams } from 'react-router';

import { useServerFeatures } from '../../../../hooks/useServerFeatures';
import { useOverlays } from '../../../lib/overlays';
import { mcpSetupPath } from '../mcpPaths';

const LABEL = 'Connect the MCP server';

/** Points people at this Factory's MCP server, when it serves one. */
export function SidebarMcpLink() {
  const features = useServerFeatures();
  const { factoryId } = useParams<{ factoryId: string }>();
  const { pathname } = useLocation();
  const overlays = useOverlays();

  if (!factoryId || !features.data?.mcp) return null;
  const url = mcpSetupPath(factoryId);

  return (
    <Sidebar.NavLink
      link={{ name: LABEL, url }}
      isActive={pathname === url || pathname.startsWith(`${url}/`)}
      render={
        <NavLink to={url} onClick={() => overlays.close('sidebar')}>
          <IconPlugin1 aria-hidden />
          <Sidebar.NavLabel>{LABEL}</Sidebar.NavLabel>
        </NavLink>
      }
    />
  );
}
