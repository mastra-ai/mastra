import { Spinner } from '@mastra/playground-ui/components/Spinner';
import { TooltipProvider } from '@mastra/playground-ui/components/Tooltip';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { MastraReactProvider } from '@mastra/react';
import type { App } from '@modelcontextprotocol/ext-apps';
import { useApp } from '@modelcontextprotocol/ext-apps/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { AppFrame, AppHost, AppToolbar, readStudioUrl } from '../../shared/host';
import { applyTheme, readResult } from '../../shared/mcp-app';
import { createMcpFetch } from '../../shared/mcp-fetch';
import { isLightTrace, TraceById } from '../../shared/trace-view';
import type { LightTrace } from '../../shared/trace-view';

/** The `get_trace` results the host handed the app, by trace id. */
type HostPages = Map<string, LightTrace>;

/**
 * The app's Mastra client, as the explorer has it: Studio's data hooks call the built-in MCP server's tools
 * through the host. A trace the host already sent starts from the page it sent.
 */
function McpClient({ app, hostPages, children }: { app: App; hostPages: HostPages; children: ReactNode }) {
  const [customFetch] = useState(() => createMcpFetch(app, () => undefined, hostPages));
  return (
    <MastraReactProvider baseUrl="https://mcp-app.mastra.invalid" customFetch={customFetch}>
      {children}
    </MastraReactProvider>
  );
}

/**
 * Draws the trace that the built-in server's `get_trace` tool returned, with Studio's timeline, and
 * loads a span's details through `get_span` when the user picks one. Both calls go back through the
 * host's MCP connection, so they run with the caller's own permissions.
 */
export function TraceViewer() {
  const [trace, setTrace] = useState<LightTrace>();
  const [problem, setProblem] = useState<string>();
  const [studioUrl, setStudioUrl] = useState<string>();
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } }),
  );
  const [hostPages] = useState<HostPages>(() => new Map());
  const { app, error } = useApp({
    appInfo: { name: 'Mastra trace viewer', version: __PACKAGE_VERSION__ },
    capabilities: {},
    onAppCreated: app => {
      app.ontoolresult = result => {
        const value = readResult(result);
        setStudioUrl(readStudioUrl(result));
        if (isLightTrace(value)) {
          hostPages.set(value.traceId, value);
          // A trace the host sends again replaces what the app loaded of it.
          void queryClient.resetQueries({ predicate: query => query.queryKey.includes(value.traceId) });
          setTrace(value);
          setProblem(undefined);
        } else setProblem(result.isError ? 'The trace could not be loaded.' : 'The tool returned no trace.');
      };
      app.onhostcontextchanged = context => applyTheme(context.theme);
    },
  });
  useEffect(() => applyTheme(app?.getHostContext()?.theme), [app]);

  const message = error?.message ?? problem;
  if (message) {
    return (
      <AppFrame>
        <Txt variant="body-sm" tone="muted" className="p-4">
          {message}
        </Txt>
      </AppFrame>
    );
  }
  if (!app || !trace) {
    return (
      <AppFrame>
        <div className="flex min-h-25 items-center justify-center">
          <Spinner size="sm" aria-label="Loading the trace" />
        </div>
      </AppFrame>
    );
  }
  return (
    <QueryClientProvider client={queryClient}>
      <McpClient app={app} hostPages={hostPages}>
        <TooltipProvider>
          <AppHost app={app} name="trace viewer" studioUrl={studioUrl}>
            <AppFrame>
              <div className="flex justify-end px-3 pt-2">
                <AppToolbar />
              </div>
              <TraceById traceId={trace.traceId} firstPage={trace} />
            </AppFrame>
          </AppHost>
        </TooltipProvider>
      </McpClient>
    </QueryClientProvider>
  );
}
