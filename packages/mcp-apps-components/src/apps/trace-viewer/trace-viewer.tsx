import { Spinner } from '@mastra/playground-ui/components/Spinner';
import { TooltipProvider } from '@mastra/playground-ui/components/Tooltip';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useApp } from '@modelcontextprotocol/ext-apps/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { AppFrame, AppHost, AppToolbar, readStudioUrl } from '../../shared/host';
import { isLightTrace } from '../../shared/light-trace';
import type { LightTrace } from '../../shared/light-trace';
import { applyTheme, readResult } from '../../shared/mcp-app';
import { OpenedTrace } from '../../shared/opened-trace';

/**
 * Draws the trace that the built-in server's `get_trace` tool returned, with Studio's timeline, and
 * loads a span's details through `get_span` when the user picks one. Both calls go back through the
 * host's MCP connection, so they run with the caller's own permissions.
 */
export function TraceViewer() {
  // Numbered per delivery: the same trace handed again reloads its later pages.
  const [delivery, setDelivery] = useState<{ trace: LightTrace; id: number }>();
  const [problem, setProblem] = useState<string>();
  const [studioUrl, setStudioUrl] = useState<string>();
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } }),
  );
  const { app, error } = useApp({
    appInfo: { name: 'Mastra trace viewer', version: __PACKAGE_VERSION__ },
    capabilities: {},
    onAppCreated: app => {
      app.ontoolresult = result => {
        const value = readResult(result);
        setStudioUrl(readStudioUrl(result));
        if (isLightTrace(value)) {
          setDelivery(previous => ({ trace: value, id: (previous?.id ?? 0) + 1 }));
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
  if (!app || !delivery) {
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
      <TooltipProvider>
        <AppHost app={app} name="trace viewer" studioUrl={studioUrl}>
          <AppFrame>
            <div className="flex justify-end px-3 pt-2">
              <AppToolbar />
            </div>
            <OpenedTrace key={delivery.trace.traceId} app={app} trace={delivery.trace} deliveryId={delivery.id} />
          </AppFrame>
        </AppHost>
      </TooltipProvider>
    </QueryClientProvider>
  );
}
