import { screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, RouterContextProvider } from 'react-router';
import { describe, expect, it, onTestFinished } from 'vitest';

import { server } from '../../../../../../../../e2e/ui/msw-server';
import {
  renderWithProviders,
  TEST_API,
  TEST_BASE_URL,
  waitForMutationsIdle,
} from '../../../../../../../../e2e/ui/render';
import { createQueryClient } from '../../../../../../../query-client';
import { prefetchSettingsSection } from '../../../../../../routeLoaders';
import { ModelRoutingSection } from '../ModelRoutingSection';

const MODELS_URL = `${TEST_BASE_URL}/factories/fp-1/settings/models`;

/** The reads sent from now on, as path and query. */
function recordReads() {
  const reads: string[] = [];
  const record = ({ request }: { request: Request }) => {
    const { pathname, search } = new URL(request.url);
    if (request.method === 'GET' && pathname.startsWith('/web/')) reads.push(`${pathname}${search}`);
  };
  server.events.on('request:start', record);
  onTestFinished(() => {
    server.events.removeListener('request:start', record);
  });
  return reads;
}

describe('Models settings prefetch', () => {
  it('sends every read the routing opens with, so the routing sends none of its own', async () => {
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/fp-1`, () =>
        HttpResponse.json({ project: { id: 'fp-1', name: 'Mastra', modelScope: 'user' } }),
      ),
      http.get(`${TEST_BASE_URL}/web/config/default-model`, () =>
        HttpResponse.json({ modelId: null, thinkingLevel: null, modelPacks: [], defaultModelPackId: null }),
      ),
    );
    // The app's client: what a loader fetched stays fresh for the page that reads it next.
    const client = createQueryClient();
    const prefetched = recordReads();
    void prefetchSettingsSection(
      { queryClient: client, api: TEST_API },
      {
        request: new Request(MODELS_URL),
        url: new URL(MODELS_URL),
        pattern: '/factories/:factoryId/settings/:section',
        params: { factoryId: 'fp-1', section: 'models' },
        context: new RouterContextProvider(),
      },
    );
    await waitForMutationsIdle(client);
    expect(prefetched).toEqual(
      expect.arrayContaining([
        '/web/factory/projects/fp-1',
        '/web/config/default-model',
        '/web/config/models?scope=user',
        '/web/config/models?scope=org',
        '/web/config/providers',
        '/web/config/custom-providers',
      ]),
    );

    const sent = recordReads();
    renderWithProviders(
      <MemoryRouter initialEntries={['/factories/fp-1/settings/models']}>
        <ModelRoutingSection factoryId="fp-1" />
      </MemoryRouter>,
      client,
    );

    expect(await screen.findByRole('radio', { name: 'Personal' })).toBeChecked();
    await waitForMutationsIdle(client);
    expect(sent.filter(read => prefetched.includes(read))).toEqual([]);
  });
});
