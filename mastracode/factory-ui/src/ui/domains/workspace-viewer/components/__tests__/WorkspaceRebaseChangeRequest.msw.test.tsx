import { Toaster } from '@mastra/playground-ui/components/Toaster';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { server } from '../../../../../../e2e/ui/msw-server';
import { TEST_BASE_URL, renderWithProviders, waitForMutationsIdle } from '../../../../../../e2e/ui/render';
import type { FactoryUserSession } from '@internal/factory-contract';
import { CHANGE_REQUEST_REFRESH_MS } from '../../../workspaces/hooks/useSessionChangeRequest';
import { WorkspaceViewerPanel } from '../WorkspaceViewerPanel';

const SESSION_ID = 'session-gitlab-1';
const SESSION_URL = `${TEST_BASE_URL}/web/user-sessions/${SESSION_ID}`;
const CHANGE_REQUEST_URL = `${SESSION_URL}/change-request`;
const REBASE_URL = `${CHANGE_REQUEST_URL}/rebase`;
const WORKSPACE = 'session-1';

Object.defineProperty(CSSStyleSheet.prototype, 'replaceSync', { value: () => {} });

const mayRebase = { recreateSandbox: false, takeOwnership: false, rebaseChangeRequest: true };

function sessionPayload(capabilities: FactoryUserSession['capabilities']) {
  return {
    id: 'row-1',
    sessionId: SESSION_ID,
    projectRepositoryId: 'link-1',
    orgId: 'org-1',
    userId: 'user-1',
    visibility: 'org',
    title: 'Add the export button',
    branch: 'factory/add-export',
    baseBranch: 'main',
    sandboxId: 'vm-1',
    sandboxWorkdir: '/home/user/app',
    materializedAt: '2026-12-01T00:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    capabilities,
  };
}

function mergeRequest(needsRebase: boolean) {
  return {
    provider: 'gitlab',
    id: '17',
    url: 'https://gitlab.example.com/acme/app/-/merge_requests/17',
    state: 'open',
    merged: false,
    headSha: needsRebase ? 'a'.repeat(40) : 'b'.repeat(40),
    needsRebase,
  };
}

/** A GitLab session whose merge request is behind `main` until the rebase route is called. */
function installHandlers({
  capabilities = mayRebase,
  needsRebase = true,
  canRebase = true,
  rebase = () => HttpResponse.json({ rebased: true, headSha: 'b'.repeat(40), checkoutSynced: true }),
}: {
  capabilities?: FactoryUserSession['capabilities'];
  needsRebase?: boolean;
  canRebase?: boolean;
  rebase?: () => Response;
} = {}) {
  const counts = { changeRequest: 0, rebase: 0 };
  let behind = needsRebase;
  const fallBehind = () => {
    behind = true;
  };
  server.use(
    http.get(`${TEST_BASE_URL}/web/workspace/changes`, () =>
      HttpResponse.json({ workspacePath: WORKSPACE, available: true, additions: 0, deletions: 0, changes: [] }),
    ),
    http.get(SESSION_URL, () => HttpResponse.json({ session: sessionPayload(capabilities) })),
    http.get(CHANGE_REQUEST_URL, () => {
      counts.changeRequest += 1;
      return HttpResponse.json({ changeRequest: mergeRequest(behind), canRebase });
    }),
    http.post(REBASE_URL, () => {
      counts.rebase += 1;
      const response = rebase();
      if (response.ok) behind = false;
      return response;
    }),
  );
  return Object.assign(counts, { fallBehind });
}

function renderPanel() {
  return renderWithProviders(
    <>
      <WorkspaceViewerPanel workspacePath={WORKSPACE} factoryProjectId="factory-1" sessionId={SESSION_ID} />
      <Toaster position="bottom-right" />
    </>,
  );
}

async function confirmRebase() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Rebase merge request' }));
  const dialog = await screen.findByRole('alertdialog');
  await user.click(within(dialog).getByRole('button', { name: 'Rebase' }));
  return dialog;
}

describe('Rebasing a merge request from the workspace panel', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rebases a merge request that fell behind and stops offering it afterwards', async () => {
    const counts = installHandlers();
    const { client } = renderPanel();

    const dialog = await confirmRebase();
    expect(within(dialog).getByText(/onto the latest main/)).toBeDefined();

    await screen.findByText('Rebased the merge request. The session is on the rebased branch.');
    await waitForMutationsIdle(client);
    expect(counts.rebase).toBe(1);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Rebase merge request' })).toBeNull());
  });

  it('offers nothing for a merge request that is up to date', async () => {
    const counts = installHandlers({ needsRebase: false });
    renderPanel();

    await waitFor(() => expect(counts.changeRequest).toBe(1));
    expect(screen.queryByRole('button', { name: 'Rebase merge request' })).toBeNull();
  });

  it('starts offering the rebase when the merge request falls behind while the panel stays open', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'], shouldAdvanceTime: true });
    const counts = installHandlers({ needsRebase: false });
    renderPanel();
    await waitFor(() => expect(counts.changeRequest).toBe(1));
    expect(screen.queryByRole('button', { name: 'Rebase merge request' })).toBeNull();

    // Someone merges into main; nothing in the session changes.
    counts.fallBehind();
    await vi.advanceTimersByTimeAsync(CHANGE_REQUEST_REFRESH_MS);

    await screen.findByRole('button', { name: 'Rebase merge request' });
  });

  it('offers nothing to a viewer the server does not let rebase', async () => {
    const counts = installHandlers({ canRebase: false });
    renderPanel();

    await waitFor(() => expect(counts.changeRequest).toBe(1));
    expect(screen.queryByRole('button', { name: 'Rebase merge request' })).toBeNull();
  });

  it('never asks the code host about sessions that cannot rebase, such as GitHub ones', async () => {
    const counts = installHandlers({ capabilities: { recreateSandbox: false, takeOwnership: false } });
    const { client } = renderPanel();

    await screen.findByRole('button', { name: /Changes|Files/ });
    await waitForMutationsIdle(client);
    expect(counts.changeRequest).toBe(0);
    expect(screen.queryByRole('button', { name: 'Rebase merge request' })).toBeNull();
  });

  it('keeps the dialog open and says why when the session holds unpushed work', async () => {
    const error =
      "The session branch 'factory/add-export' has commits that were never pushed. Push them, then try again.";
    const counts = installHandlers({ rebase: () => HttpResponse.json({ error }, { status: 409 }) });
    const { client } = renderPanel();

    const dialog = await confirmRebase();

    expect((await within(dialog).findByRole('alert')).textContent).toBe(error);
    await waitForMutationsIdle(client);
    expect(counts.rebase).toBe(1);
    // Still open, so the reason stays readable and the rebase can be retried.
    expect(screen.getByRole('alertdialog')).toBe(dialog);
  });

  it('says the session will follow when GitLab is still rebasing, and closes the dialog', async () => {
    const counts = installHandlers({
      rebase: () => HttpResponse.json({ rebased: false, pending: true }, { status: 202 }),
    });
    const { client } = renderPanel();

    await confirmRebase();

    await screen.findByText(
      'Still rebasing the merge request. The session moves onto the rebased branch when the code host finishes.',
    );
    await waitForMutationsIdle(client);
    expect(counts.rebase).toBe(1);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('keeps what to do next on screen when GitLab rebased but the session checkout could not follow', async () => {
    const recovery =
      'The remote branch now tracks files this checkout holds as untracked or ignored local files: .env. Move or delete them, then run `git checkout -B factory/add-export bbbb` in the checkout.';
    const counts = installHandlers({
      rebase: () =>
        HttpResponse.json({ rebased: true, headSha: 'b'.repeat(40), checkoutSynced: false, error: recovery }),
    });
    const { client } = renderPanel();

    await confirmRebase();

    const dialog = await screen.findByRole('alertdialog', {
      name: 'Rebased the merge request, but this session did not follow',
    });
    expect(within(dialog).getByRole('alert').textContent).toBe(recovery);
    // The refetches the rebase set off now say no rebase is needed; the instructions must outlive them.
    await waitForMutationsIdle(client);
    expect(counts.changeRequest).toBeGreaterThan(1);
    expect(within(screen.getByRole('alertdialog')).getByRole('alert').textContent).toBe(recovery);
    // The rebase itself is done: there is nothing to run again.
    expect(within(dialog).queryByRole('button', { name: 'Rebase' })).toBeNull();

    await userEvent.setup().click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Rebase merge request' })).toBeNull();
  });
});
