// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { MastraReactProvider } from '../../../mastra-react-provider';
import { server } from '../../../test/msw-server';
import { useTracesCapabilities } from '../use-traces-capabilities';

const BASE_URL = 'http://localhost:4111';
const CAPABILITIES_URL = `${BASE_URL}/api/observability/capabilities`;

function Wrapper({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </MastraReactProvider>
  );
}

/** A traces page: its skeleton while loading, then an explorer whose parts read the capabilities again. */
function TracesPage() {
  const capabilities = useTracesCapabilities();
  if (capabilities.isLoading) return <p>Loading traces</p>;
  return <Explorer />;
}

function Explorer() {
  const capabilities = useTracesCapabilities();
  return <p>{capabilities.isLoading ? 'Loading traces' : 'Explorer'}</p>;
}

afterEach(() => {
  cleanup();
});

describe('useTracesCapabilities', () => {
  describe('when the capabilities request fails', () => {
    it('settles on the explorer instead of loading again each time a part of it mounts', async () => {
      let requests = 0;
      server.use(
        http.get(CAPABILITIES_URL, () => {
          requests += 1;
          return HttpResponse.json({ error: 'Bad gateway' }, { status: 502 });
        }),
      );

      render(<TracesPage />, { wrapper: Wrapper });

      // The client retries a 5xx itself before the query fails.
      await screen.findByText('Explorer', undefined, { timeout: 5000 });
      const requestsWhenSettled = requests;
      await new Promise(resolve => setTimeout(resolve, 500));

      expect(screen.getByText('Explorer')).toBeTruthy();
      expect(requests).toBe(requestsWhenSettled);
    });
  });
});
