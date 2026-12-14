import { TooltipProvider } from '@mastra/playground-ui/components/Tooltip';
import { MastraReactProvider } from '@mastra/react';
import type { App } from '@modelcontextprotocol/ext-apps';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { AppFrame, AppHost } from '../../shared/host';
import { createMcpFetch } from '../../shared/mcp-fetch';
import { ExplorerViews } from './explorer-views';
import type { Opened } from './opened';

/** The explorer's client: its queries go through the app's tools, with the opened query applied until cleared. */
export function Explorer({ app, opened: initial, studioUrl }: { app: App; opened: Opened; studioUrl?: string }) {
  const [opened, setOpened] = useState(initial);
  const filter = useRef(opened.filter);
  filter.current = opened.filter;
  const customFetch = useMemo(() => createMcpFetch(app, () => filter.current), [app]);
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } }),
  );
  // Clearing the opened query changes what every trace and log query returns.
  const clearQuery = () => {
    setOpened(current => ({ ...current, filter: undefined }));
    filter.current = undefined;
    void queryClient.resetQueries();
  };

  return (
    <QueryClientProvider client={queryClient}>
      <MastraReactProvider baseUrl="https://mcp-app.mastra.invalid" customFetch={customFetch}>
        <TooltipProvider>
          <AppHost app={app} name="observability explorer" studioUrl={studioUrl}>
            <AppFrame fixed>
              <ExplorerViews app={app} opened={opened} onClearQuery={clearQuery} />
            </AppFrame>
          </AppHost>
        </TooltipProvider>
      </MastraReactProvider>
    </QueryClientProvider>
  );
}
