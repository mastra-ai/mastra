import { screen, within } from '@testing-library/react';
import { delay, http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';

import type { WorkspaceChange, WorkspaceChanges } from '@internal/factory-contract';
import { server } from '../../../../../../e2e/ui/msw-server';
import { TEST_BASE_URL, renderWithProviders } from '../../../../../../e2e/ui/render';
import type { WorkspacePanelPage } from '../../context/WorkspacePanelContext';
import { OpenSessionWorkspace } from './OpenSessionWorkspace';
import userEvent from '@testing-library/user-event';

const WORKSPACE = '/workspace/overview-changes';
const SESSION_ID = 'session-overview-1';
const SESSION_URL = `${TEST_BASE_URL}/web/user-sessions/${SESSION_ID}`;

Object.defineProperty(CSSStyleSheet.prototype, 'replaceSync', { value: () => {} });

function serveChanges(changes: WorkspaceChange[]) {
  const body: WorkspaceChanges = {
    workspacePath: WORKSPACE,
    available: true,
    changes,
    additions: changes.reduce((sum, change) => sum + (change.additions ?? 0), 0),
    deletions: changes.reduce((sum, change) => sum + (change.deletions ?? 0), 0),
  };
  server.use(http.get(`${TEST_BASE_URL}/web/workspace/changes`, () => HttpResponse.json(body)));
}

const modified = (path: string, additions: number, deletions: number): WorkspaceChange => ({
  path,
  status: 'modified',
  additions,
  deletions,
});

describe('workspace overview of the branch’s changes', () => {
  it('says how many lines a small change touches and puts what conflicts first', async () => {
    serveChanges([
      modified('packages/core/src/retry.test.ts', 96, 0),
      { path: 'packages/core/src/retry.ts', status: 'conflicted' },
      modified('CHANGELOG.md', 3, 1),
    ]);

    renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);

    const changes = await screen.findByRole('button', { name: 'Changes, 3 files, 1 conflict' });
    expect(changes).toHaveAccessibleDescription(/99 additions and 1 deletion$/);
    const files = Array.from(changes.querySelectorAll('[data-path]'), tile => tile.getAttribute('data-path'));
    expect(files).toEqual(['packages/core/src/retry.ts', 'packages/core/src/retry.test.ts', 'CHANGELOG.md']);
    expect(within(screen.getByRole('region', { name: 'Workspace' })).getByText('1 conflict')).toBeInTheDocument();
  });

  it('counts the files of a large change it draws no tile for', async () => {
    serveChanges(Array.from({ length: 150 }, (_, index) => modified(`src/file-${index}.ts`, index, 1)));

    renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);

    const changes = await screen.findByRole('button', { name: 'Changes, 150 files' });
    expect(changes.querySelectorAll('[data-path]')).toHaveLength(4);
    expect(changes).toHaveTextContent('+146');
  });

  it('names the file under a tile the viewer points at', async () => {
    serveChanges([modified('README.md', 1, 0), modified('src/retry.ts', 7, 2)]);
    const user = userEvent.setup();

    renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);

    const changes = await screen.findByRole('button', { name: 'Changes, 2 files' });
    const tile = changes.querySelector('[data-path="src/retry.ts"]');
    if (!(tile instanceof HTMLElement)) throw new Error('No tile for src/retry.ts');
    await user.hover(tile);

    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent('retry.ts');
    expect(tooltip).toHaveTextContent('src');
    expect(tooltip).toHaveTextContent('+7');
  });

  it('says so when the branch changed nothing', async () => {
    serveChanges([]);

    renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);

    expect(await screen.findByRole('button', { name: 'Changes, 0 files' })).toHaveTextContent('No changes');
  });

  it('offers only the files of a checkout git could not read, without blaming the sandbox', async () => {
    server.use(
      http.get(`${TEST_BASE_URL}/web/workspace/changes`, () =>
        HttpResponse.json({ workspacePath: WORKSPACE, available: false, reason: 'unreadable', changes: [] }),
      ),
    );

    renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);

    expect(await screen.findByRole('button', { name: 'Show files' })).toBeEnabled();
    expect(screen.queryByText('Changes unavailable')).not.toBeInTheDocument();
    expect(screen.queryByText(/sandbox/i)).not.toBeInTheDocument();
  });
});

describe('workspace overview of the card’s own pull request', () => {
  const page: WorkspacePanelPage = {
    subject: lead => lead,
    overview: () => <a href="https://github.com/mastra-ai/mastra/pull/30895">#30895</a>,
    panels: workspace => workspace?.({ repository: 'mastra-ai/mastra' }),
  };

  it.each([
    [
      'while the branch details load',
      () => delay('infinite'),
      () => screen.findByLabelText('Loading workspace details'),
    ],
    [
      'when the branch details fail to load',
      () => HttpResponse.json({ error: 'boom' }, { status: 500 }),
      () => screen.findByText('Branch details unavailable'),
    ],
  ])('keeps the pull request and the changes reachable %s', async (_, answer, branchRow) => {
    serveChanges([modified('README.md', 1, 0)]);
    server.use(http.get(SESSION_URL, answer));

    renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} sessionId={SESSION_ID} page={page} />);

    expect(await branchRow()).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '#30895' })).toHaveAttribute(
      'href',
      'https://github.com/mastra-ai/mastra/pull/30895',
    );
    expect(await screen.findByRole('button', { name: 'Changes, 1 file' })).toBeEnabled();
  });
});
