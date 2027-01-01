import type { BrowserContext } from '@playwright/test';

/** Answers the page's API requests from the MSW fixture, and a session's event stream from `sessionStream` when given. */
export function relayToFixture(
  context: BrowserContext,
  baseURL: string | undefined,
  { sessionStream }: { sessionStream?: string } = {},
) {
  return context.route(
    url => url.origin === baseURL && /^\/(web|auth|api)\//.test(url.pathname),
    async route => {
      const request = route.request();
      if (sessionStream && /\/sessions\/[^/]+\/stream/.test(request.url())) {
        return route.continue({ url: sessionStream });
      }
      const response = await fetch(request.url(), { method: request.method() });
      // The fixture's streams never end; left pending, they stay open and idle as in the app.
      if (response.headers.get('content-type')?.startsWith('text/event-stream')) return response.body?.cancel();
      await route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: await response.text(),
      });
    },
  );
}
