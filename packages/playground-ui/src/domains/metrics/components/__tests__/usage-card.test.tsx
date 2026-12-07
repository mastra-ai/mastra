// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import { delay, http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { Usage } from './fixtures/hosts/usage';
import { emptyBreakdownFixture, modelSpendBreakdownFixture } from './fixtures/metrics';
import {
  BREAKDOWN_API,
  failingMetrics,
  openViewMenu,
  pendingMetrics,
  pickView,
  readMetricRequest,
  renderInMetrics,
  seedMetrics,
} from './metrics-msw';
import { server } from '@/test/msw-server';

describe('UsageCard', () => {
  it('shows its title and view menu while the data loads', async () => {
    pendingMetrics();
    renderInMetrics(<Usage />);
    expect(await openViewMenu('Usage by agent')).toEqual(['Usage by agent', 'Usage by model', 'Usage by thread']);
  });

  it('keeps the view menu when the data fails to load', async () => {
    failingMetrics();
    renderInMetrics(<Usage />);
    expect(await screen.findByText(/Couldn't load this data/)).toBeDefined();
    expect(await openViewMenu('Usage by agent')).toContain('Usage by model');
  });

  it("waits for a newly opened view's spend instead of showing the previous view's rows", async () => {
    seedMetrics();
    server.use(
      http.post(BREAKDOWN_API, async ({ request }) => {
        const { groupBy } = await readMetricRequest(request);
        if (groupBy.includes('threadId')) await delay('infinite');
        return HttpResponse.json(groupBy.includes('model') ? modelSpendBreakdownFixture : emptyBreakdownFixture);
      }),
    );
    renderInMetrics(<Usage />);

    await pickView('Usage by agent', 'Usage by model');
    expect(await screen.findByText('gpt-5')).toBeDefined();

    await pickView('Usage by model', 'Usage by thread');
    expect(await screen.findByRole('button', { name: 'Usage by thread' })).toBeDefined();
    expect(screen.queryByText('gpt-5')).toBeNull();
    expect(screen.queryByText('unknown')).toBeNull();
  });
});
