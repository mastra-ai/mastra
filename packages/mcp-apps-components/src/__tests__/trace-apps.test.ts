// The built package, as consumers (and `@mastra/server`) install it.
import { observabilityExplorerApp } from '@mastra/mcp-apps-components/observability-explorer';
import { traceViewerApp } from '@mastra/mcp-apps-components/trace-viewer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveAndConnect } from './greeting-server';
import { EXPLORER_URI } from './observability-explorer-server';
import { TRACE_VIEWER_URI, traceServer } from './trace-server';

let host: Awaited<ReturnType<typeof serveAndConnect>>;
beforeAll(async () => {
  host = await serveAndConnect(
    traceServer({ appResources: { [TRACE_VIEWER_URI]: traceViewerApp, [EXPLORER_URI]: observabilityExplorerApp } })
      .server,
  );
});
afterAll(() => host.close());

// Hosts load an app's HTML into a sandboxed iframe that can't fetch sibling files.
describe.each([
  ['trace viewer', TRACE_VIEWER_URI],
  ['observability explorer', EXPLORER_URI],
])('the %s', (_name, uri) => {
  it('is served, styles included, as one self-contained page', async () => {
    const { contents } = await host.client.readResource({ uri });
    const [page] = contents;
    const html = page && 'text' in page ? page.text : '';

    expect(page?.mimeType).toBe('text/html;profile=mcp-app');
    expect(html).toContain('<div id="root"></div>');
    expect(html).toMatch(/<script type="module"[^>]*>\S/);
    expect(html).toMatch(/<style[^>]*>\S/);
    expect(html).not.toMatch(/<script[^>]*\ssrc=/);
    expect(html).not.toMatch(/<link[^>]*rel="stylesheet"/);
    // Apps draw span messages with the chat's `MessageRowView` and their own tool cards, so the page grows with the
    // shared chat code; prettier is still swapped for a light stand-in (see scripts/build-apps.ts). The explorer was
    // 4.52 MB in December 2026; the budget leaves room for ordinary growth and still catches a bundling regression.
    expect(html.length).toBeLessThan(4_600_000);
  });
});

it('links get_trace to the trace viewer', async () => {
  const { tools } = await host.client.listTools();
  expect(tools.find(tool => tool.name === 'get_trace')?._meta).toMatchObject({ ui: { resourceUri: TRACE_VIEWER_URI } });
});
