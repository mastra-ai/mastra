import { Spinner } from '@mastra/playground-ui/components/Spinner';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useApp } from '@modelcontextprotocol/ext-apps/react';
import { useEffect, useState } from 'react';
import { AppFrame, readStudioUrl } from '../../shared/host';
import { applyTheme } from '../../shared/mcp-app';
import { Explorer } from './explorer';
import { toOpened } from './opened';
import type { Opened } from './opened';

/**
 * Studio's observability pages: the observability explorer (filters, field and value discovery, histogram, sort and
 * paging), its span and thread lists, the logs list, and the metrics dashboard, served by the built-in MCP
 * server's observability tools. It opens on the tab of the tool that opened it. Opening a row draws the trace
 * with the trace viewer's timeline.
 */
export function ObservabilityExplorer() {
  const [opened, setOpened] = useState<Opened>();
  const [studioUrl, setStudioUrl] = useState<string>();
  const { app, error } = useApp({
    appInfo: { name: 'Mastra observability explorer', version: __PACKAGE_VERSION__ },
    capabilities: {},
    onAppCreated: app => {
      const tool = () => app.getHostContext()?.toolInfo?.tool.name;
      app.ontoolinput = ({ arguments: args }) => setOpened(current => current ?? toOpened(tool(), args));
      // Hosts may skip the input; the result still means the tool ran.
      app.ontoolresult = result => {
        setStudioUrl(readStudioUrl(result));
        setOpened(current => current ?? toOpened(tool(), undefined));
      };
      app.onhostcontextchanged = context => applyTheme(context.theme);
    },
  });
  useEffect(() => applyTheme(app?.getHostContext()?.theme), [app]);

  if (error) {
    return (
      <AppFrame>
        <Txt variant="body-sm" tone="muted" className="p-4">
          {error.message}
        </Txt>
      </AppFrame>
    );
  }
  if (!app || !opened) {
    return (
      <AppFrame>
        <div className="flex min-h-25 items-center justify-center">
          <Spinner size="sm" aria-label="Loading traces" />
        </div>
      </AppFrame>
    );
  }
  return <Explorer app={app} opened={opened} studioUrl={studioUrl} />;
}
