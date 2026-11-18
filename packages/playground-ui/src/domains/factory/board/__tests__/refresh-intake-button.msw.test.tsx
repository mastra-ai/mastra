// @vitest-environment jsdom
import type { IntakeRefreshResponse } from '@mastra/client-js';
import { factoryKeys, useRefreshIntake } from '@mastra/react/hooks/factory';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';

import { RefreshIntakeButton } from '../refresh-intake-button';
import { Toaster } from '@/ds/components/Toaster';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL, waitForMutationsIdle } from '@/test/render';

const FP = 'factory 1';
const REFRESH_URL = `${TEST_BASE_URL}/web/factory/projects/factory%201/intake/refresh`;

type Summary = Extract<IntakeRefreshResponse['integrations'][number], { status: 'refreshed' }>['summary'];

function summary(fields: Partial<Summary> = {}): Summary {
  return { checked: 0, updated: 0, closed: 0, observed: 0, failed: 0, ...fields };
}

function serveRefresh(response: IntakeRefreshResponse) {
  let release!: () => void;
  const released = new Promise<void>(resolve => (release = resolve));
  let calls = 0;
  server.use(
    http.post(REFRESH_URL, async () => {
      calls += 1;
      await released;
      return HttpResponse.json(response);
    }),
  );
  return { release, calls: () => calls };
}

/** The board toolbar's wiring: `useBoardContent` hands the button `useRefreshIntake`'s write. */
function BoardRefresh() {
  const refresh = useRefreshIntake(FP);
  return <RefreshIntakeButton refresh={() => refresh.mutateAsync()} />;
}

function renderButton() {
  return renderWithProviders(
    <>
      <BoardRefresh />
      <Toaster />
    </>,
  );
}

describe('Refresh intake', () => {
  it("reconciles the project's intake sources, then re-reads the board's cards and the items not routed", async () => {
    const refresh = serveRefresh({
      integrations: [
        { integrationId: 'jira', status: 'refreshed', summary: summary({ checked: 3, updated: 1 }) },
        { integrationId: 'github', status: 'refreshed', summary: summary({ checked: 2, observed: 1 }) },
      ],
    });
    const { queryClient } = renderButton();
    const phasesKey = factoryKeys.boardPhases(FP, 'work');
    queryClient.setQueryData(phasesKey, { workItems: [] });
    queryClient.setQueryData(factoryKeys.intakeNotRouted(FP), { pages: [], pageParams: [] });

    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Refresh intake' });
    await userEvent.click(button);

    // One refresh at a time: the button loads until every integration has finished.
    await waitFor(() => expect(button.getAttribute('aria-busy')).toBe('true'));
    await userEvent.click(button);
    expect(refresh.calls()).toBe(1);

    refresh.release();
    expect(await screen.findByText('Intake refreshed')).toBeTruthy();
    await waitForMutationsIdle(queryClient);
    expect(button.getAttribute('aria-busy')).toBeNull();
    expect(queryClient.getQueryState(phasesKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(factoryKeys.intakeNotRouted(FP))?.isInvalidated).toBe(true);
  });

  it('names the integrations that could not refresh, and the items that could not be read', async () => {
    serveRefresh({
      integrations: [
        { integrationId: 'jira', status: 'refreshed', summary: summary({ checked: 3 }) },
        { integrationId: 'linear', status: 'failed' },
        { integrationId: 'incident-io', status: 'failed' },
      ],
    }).release();
    const { queryClient } = renderButton();

    await userEvent.click(screen.getByRole('button', { name: 'Refresh intake' }));
    expect(await screen.findByText("Couldn't refresh Linear, incident.io")).toBeTruthy();
    await waitForMutationsIdle(queryClient);

    serveRefresh({
      integrations: [{ integrationId: 'vanta', status: 'refreshed', summary: summary({ checked: 4, failed: 2 }) }],
    }).release();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh intake' }));
    expect(await screen.findByText("Intake refreshed, but 2 item(s) couldn't be read")).toBeTruthy();
  });

  it('says so when no intake source can refresh yet, and when the project was just refreshed', async () => {
    serveRefresh({ integrations: [] }).release();
    const { queryClient } = renderButton();

    await userEvent.click(screen.getByRole('button', { name: 'Refresh intake' }));
    expect(await screen.findByText('No intake source can be refreshed yet')).toBeTruthy();
    await waitForMutationsIdle(queryClient);

    server.use(
      http.post(REFRESH_URL, () =>
        HttpResponse.json(
          {
            error: 'intake_refresh_too_soon',
            message: 'This project was just refreshed. Try again in a minute.',
            retryAfterSeconds: 42,
          },
          { status: 429, headers: { 'Retry-After': '42' } },
        ),
      ),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Refresh intake' }));
    expect(await screen.findByText('This project was just refreshed. Try again in a minute.')).toBeTruthy();
  });

  it('stays disabled while the board loads', () => {
    renderWithProviders(<RefreshIntakeButton />);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Refresh intake' }).disabled).toBe(true);
  });
});
