import { Toaster } from '@mastra/playground-ui/components/Toaster';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { server } from '../../../../../../e2e/ui/msw-server';
import { queryKeys } from '../../../../../api/keys';
import { TEST_BASE_URL, renderWithProviders, waitForMutationsIdle } from '../../../../../../e2e/ui/render';
import type { FactoryUserSession } from '@internal/factory-contract';
import {
  CHANGE_REQUEST_REFRESH_MS,
  PENDING_REBASE_REFRESH_MS,
} from '../../../workspaces/hooks/useSessionChangeRequest';
import type { SessionBackgroundRebase } from '../../../workspaces/services/user-sessions';
import { unknownLanguageFile } from './fixtures/workspace-file';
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
    baseBranch: 'main',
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
  const counts = { changeRequest: 0, rebase: 0, changes: 0 };
  let behind = needsRebase;
  const fallBehind = () => {
    behind = true;
  };
  /** What the server says about a rebase that outlived its request. */
  let background: SessionBackgroundRebase | undefined;
  const setBackgroundRebase = (next: SessionBackgroundRebase) => {
    background = next;
    if (next.status === 'synced' || next.status === 'unsynced') behind = false;
  };
  server.use(
    http.get(`${TEST_BASE_URL}/web/workspace/changes`, () => {
      counts.changes += 1;
      return HttpResponse.json({ workspacePath: WORKSPACE, available: true, additions: 0, deletions: 0, changes: [] });
    }),
    http.get(SESSION_URL, () => HttpResponse.json({ session: sessionPayload(capabilities) })),
    http.get(CHANGE_REQUEST_URL, () => {
      counts.changeRequest += 1;
      return HttpResponse.json({
        changeRequest: mergeRequest(behind),
        canRebase,
        ...(background ? { rebase: background } : {}),
      });
    }),
    http.post(REBASE_URL, () => {
      counts.rebase += 1;
      const response = rebase();
      if (response.status === 200) behind = false;
      return response;
    }),
  );
  return Object.assign(counts, { fallBehind, setBackgroundRebase });
}

function renderPanel() {
  return renderWithProviders(
    <>
      <WorkspaceViewerPanel workspacePath={WORKSPACE} factoryProjectId="factory-1" sessionId={SESSION_ID} />
      <Toaster position="bottom-right" />
    </>,
  );
}

async function confirmRebase(expectedBase = 'main') {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Rebase merge request' }));
  const dialog = await screen.findByRole('alertdialog');
  expect(dialog.textContent).toContain(`onto the latest ${expectedBase}`);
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

    await confirmRebase();

    await screen.findByText('Rebased the merge request. The session is on the rebased branch.');
    await waitForMutationsIdle(client);
    expect(counts.rebase).toBe(1);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Rebase merge request' })).toBeNull());
  });

  it.each([
    { change: 'a push', update: { headSha: 'c'.repeat(40) } },
    { change: 'a new target branch', update: { baseBranch: 'release' } },
    { change: 'a replacement merge request', update: { id: '18' } },
  ])('requires a new confirmation after $change', async ({ update }) => {
    const counts = installHandlers();
    const { client } = renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Rebase merge request' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('aaaaaaaa');
    const next = { ...mergeRequest(true), ...update };
    server.use(http.get(CHANGE_REQUEST_URL, () => HttpResponse.json({ changeRequest: next, canRebase: true })));
    await client.invalidateQueries({ queryKey: queryKeys.sessionChangeRequest(SESSION_ID) });
    await within(dialog).findByRole('alert');
    expect(within(dialog).getByRole('button', { name: 'Rebase' })).toBeDisabled();
    expect(counts.rebase).toBe(0);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    let submitted: unknown;
    server.use(
      http.post(REBASE_URL, async ({ request }) => {
        submitted = await request.json();
        return HttpResponse.json({ rebased: true, headSha: 'd'.repeat(40), checkoutSynced: true });
      }),
    );
    await confirmRebase(next.baseBranch);
    await waitForMutationsIdle(client);
    expect(submitted).toEqual({
      expectedHeadSha: next.headSha,
      expectedBaseBranch: next.baseBranch,
      expectedChangeRequestId: next.id,
    });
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

  it('keeps the GitLab failure visible when a conflict removes the rebase offer at the same commit', async () => {
    const reason = 'GitLab could not rebase this merge request: Resolve the conflicts locally.';
    const counts = installHandlers({
      rebase: () => {
        server.use(
          http.get(CHANGE_REQUEST_URL, () =>
            HttpResponse.json({ changeRequest: { ...mergeRequest(true), needsRebase: false }, canRebase: true }),
          ),
        );
        return HttpResponse.json({ error: reason }, { status: 409 });
      },
    });
    const { client } = renderPanel();

    const dialog = await confirmRebase();

    await waitForMutationsIdle(client);
    expect(within(dialog).getByRole('button', { name: 'Rebase' })).toBeDisabled();
    expect(within(dialog).getByRole('alert').textContent).toBe(reason);
    expect(counts.rebase).toBe(1);
  });

  /** GitLab takes the rebase but is still running it when the request is answered. */
  async function startRebaseGitLabFinishesLater() {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'], shouldAdvanceTime: true });
    const server = installHandlers({
      rebase: () => {
        server.setBackgroundRebase({ id: 'attempt-1', status: 'pending' });
        return HttpResponse.json({ rebased: false, pending: true }, { status: 202 });
      },
    });
    const { client } = renderPanel();
    await confirmRebase();
    await screen.findByText(
      'Still rebasing the merge request. The session moves onto the rebased branch when the code host finishes.',
    );
    await waitForMutationsIdle(client);
    // The dialog closes and the action is not offered again while the rebase runs.
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Rebase merge request' })).toBeNull();
    return { server, client };
  }

  it('reads the checkout again when the first status after a 202 is already synced', async () => {
    const counts = installHandlers({
      rebase: () => HttpResponse.json({ rebased: false, pending: true }, { status: 202 }),
    });
    const { client } = renderPanel();
    await screen.findByRole('button', { name: 'Rebase merge request' });
    await waitForMutationsIdle(client);

    // The immediate checkout read still sees the old branch. The status read lands just after sync.
    const before = counts.changes;
    server.use(
      http.get(CHANGE_REQUEST_URL, async () => {
        await waitFor(() => expect(counts.changes).toBeGreaterThan(before));
        return HttpResponse.json({
          changeRequest: mergeRequest(false),
          canRebase: true,
          rebase: { id: 'quick', status: 'synced', headSha: 'b'.repeat(40) },
        });
      }),
    );
    await confirmRebase();

    await waitFor(() => expect(counts.changes).toBe(before + 2));
    await waitForMutationsIdle(client);
    expect(screen.queryByText('Rebased the merge request. The session is on the rebased branch.')).toBeNull();
  });

  it('updates an open file when GitLab finishes while the overview is closed', async () => {
    const { server: attempt, client } = await startRebaseGitLabFinishesLater();
    let content = 'Old checkout';
    const { path, name } = unknownLanguageFile;
    server.use(
      http.get(`${TEST_BASE_URL}/web/workspace/tree`, () =>
        HttpResponse.json({
          workspacePath: WORKSPACE,
          path: '',
          available: true,
          entries: [{ name, path, type: 'file' }],
        }),
      ),
      http.get(`${TEST_BASE_URL}/web/workspace/file`, () => HttpResponse.json({ ...unknownLanguageFile, content })),
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Changes/ }));
    await user.click(await screen.findByText(name));
    await screen.findByText('Old checkout');

    content = 'Rebased checkout';
    attempt.setBackgroundRebase({ id: 'attempt-1', status: 'synced', headSha: 'b'.repeat(40) });
    await vi.advanceTimersByTimeAsync(PENDING_REBASE_REFRESH_MS);

    await screen.findByText('Rebased checkout');
    await waitForMutationsIdle(client);
  });

  it('follows a rebase GitLab finishes later and refreshes what it read from the checkout', async () => {
    const { server, client } = await startRebaseGitLabFinishesLater();
    expect(server.rebase).toBe(1);
    const changesBefore = server.changes;

    server.setBackgroundRebase({ id: 'attempt-1', status: 'synced', headSha: 'b'.repeat(40) });
    await vi.advanceTimersByTimeAsync(PENDING_REBASE_REFRESH_MS);

    await screen.findByText('Rebased the merge request. The session is on the rebased branch.');
    await waitForMutationsIdle(client);
    // The checkout moved after the first refetch, so the panel reads it again.
    expect(server.changes).toBeGreaterThan(changesBefore);
    expect(screen.queryByRole('button', { name: 'Rebase merge request' })).toBeNull();
  });

  it('offers recovery when polling stops and disables a stale resume confirmation', async () => {
    const { server, client } = await startRebaseGitLabFinishesLater();
    server.setBackgroundRebase({ id: 'attempt-1', status: 'recoverable' });
    await vi.advanceTimersByTimeAsync(PENDING_REBASE_REFRESH_MS);
    await screen.findByText(
      'Factory stopped waiting for GitLab. Choose Resume checkout sync to check the rebase again.',
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Resume checkout sync' }));
    const dialog = await screen.findByRole('alertdialog');
    server.setBackgroundRebase({ id: 'attempt-2', status: 'recoverable' });
    await client.invalidateQueries({ queryKey: queryKeys.sessionChangeRequest(SESSION_ID) });
    await within(dialog).findByRole('alert');
    expect(within(dialog).getByRole('button', { name: 'Resume checkout sync' })).toBeDisabled();
    expect(server.rebase).toBe(1);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitForMutationsIdle(client);
  });

  it('resumes the saved attempt after restart even when GitLab no longer requests a rebase', async () => {
    const attempt = installHandlers({ needsRebase: false });
    const id = '0950d963-e49e-4dd5-86b0-db107490946e';
    attempt.setBackgroundRebase({ id, status: 'recoverable' });
    const submissions: unknown[] = [];
    server.use(
      http.post(REBASE_URL, async ({ request }) => {
        submissions.push(await request.json());
        attempt.setBackgroundRebase({ id, status: 'synced', headSha: 'b'.repeat(40) });
        return HttpResponse.json({ rebased: true, headSha: 'b'.repeat(40), checkoutSynced: true });
      }),
    );
    const { client } = renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Resume checkout sync' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('without starting another rebase');
    expect(submissions).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Resume checkout sync' }));
    await screen.findByText('Rebased the merge request. The session is on the rebased branch.');
    await waitForMutationsIdle(client);
    expect(submissions).toEqual([{ resumeAttemptId: id }]);
    expect(screen.queryByRole('button', { name: 'Resume checkout sync' })).toBeNull();
  });

  it('shows how to finish the checkout when a rebase GitLab finished later could not be followed', async () => {
    const { server, client } = await startRebaseGitLabFinishesLater();
    const recovery = 'Move .env aside, then choose Resume checkout sync in the workspace.';

    server.setBackgroundRebase({ id: 'attempt-1', status: 'unsynced', headSha: 'b'.repeat(40), error: recovery });
    await vi.advanceTimersByTimeAsync(PENDING_REBASE_REFRESH_MS);

    const dialog = await screen.findByRole('alertdialog', {
      name: 'Rebased the merge request, but this session did not follow',
    });
    expect(within(dialog).getByRole('alert').textContent).toBe(recovery);
    await waitForMutationsIdle(client);
    await userEvent.setup().click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    // Told once: later reads of the same result do not bring the dialog back.
    await vi.advanceTimersByTimeAsync(CHANGE_REQUEST_REFRESH_MS);
    await waitForMutationsIdle(client);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('says why when a rebase GitLab finished later failed, and offers it again', async () => {
    const { server } = await startRebaseGitLabFinishesLater();
    const reason = 'GitLab could not rebase this merge request: Rebase locally, resolve all conflicts.';

    server.setBackgroundRebase({ id: 'attempt-1', status: 'failed', error: reason });
    await vi.advanceTimersByTimeAsync(PENDING_REBASE_REFRESH_MS);

    const dialog = await screen.findByRole('alertdialog', { name: 'Could not rebase the merge request' });
    expect(within(dialog).getByRole('alert').textContent).toBe(reason);
    await userEvent.setup().click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await screen.findByRole('button', { name: 'Rebase merge request' });
  });

  it('shows a failed background rebase to a panel opened after it happened', async () => {
    const server = installHandlers();
    server.setBackgroundRebase({ id: 'attempt-0', status: 'unsynced', headSha: 'b'.repeat(40), error: 'Move .env.' });
    const { client } = renderPanel();

    const dialog = await screen.findByRole('alertdialog', {
      name: 'Rebased the merge request, but this session did not follow',
    });
    expect(within(dialog).getByRole('alert').textContent).toBe('Move .env.');
    await waitForMutationsIdle(client);
  });

  it('keeps what to do next on screen when GitLab rebased but the session checkout could not follow', async () => {
    const recovery =
      'The remote branch now tracks files this checkout holds as untracked or ignored local files: .env. Move them aside, then choose Resume checkout sync in the workspace.';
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
