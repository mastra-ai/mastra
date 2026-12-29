import { ChatTranscriptContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatTranscriptContext';
import type { ChatTranscriptApi } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatTranscriptContext';
import {
  initialTranscript,
  transcriptReducer,
} from '@mastra/playground-ui/domains/factory/session/thread/chat/services/transcript';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { UserEvent } from '@testing-library/user-event';
import { delay, http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { WorkspaceChangePatches, WorkspaceChanges, WorkspaceChangesScope } from '@internal/factory-contract';
import { server } from '../../../../../../e2e/ui/msw-server';
import { openPropertiesMenu, openPropertySubmenu } from '../../../../../../e2e/ui/properties-menu';
import { TEST_BASE_URL, renderWithProviders, waitForMutationsIdle } from '../../../../../../e2e/ui/render';
import { OpenSessionWorkspace } from './OpenSessionWorkspace';
import {
  htmlFile,
  largeTypescriptFile,
  markdownFile,
  typescriptFile,
  unknownLanguageFile,
  unsupportedFile,
} from './fixtures/workspace-file';

const TREE_URL = `${TEST_BASE_URL}/web/workspace/tree`;
const FILE_URL = `${TEST_BASE_URL}/web/workspace/file`;
const CHANGES_URL = `${TEST_BASE_URL}/web/workspace/changes`;
const PATCHES_URL = `${TEST_BASE_URL}/web/workspace/changes/patches`;
const WORKSPACE = 'session-1';
const ROOT_PATH = '/workspace';

const TREE: Record<string, Array<{ name: string; path: string; type: 'file' | 'directory'; size?: number }>> = {
  '': [
    { name: 'src', path: 'src', type: 'directory' },
    { name: 'README.md', path: 'README.md', type: 'file', size: 9 },
  ],
  src: [{ name: 'agent.ts', path: 'src/agent.ts', type: 'file', size: 13 }],
};

Object.defineProperty(CSSStyleSheet.prototype, 'replaceSync', { value: () => {} });

function installHandlers() {
  const fileRequests: Array<string | null> = [];
  const treeRequests: string[] = [];
  server.use(
    http.get(TREE_URL, ({ request }) => {
      const path = new URL(request.url).searchParams.get('path') ?? '';
      treeRequests.push(path);
      return HttpResponse.json({
        workspacePath: WORKSPACE,
        rootPath: ROOT_PATH,
        path,
        available: true,
        entries: TREE[path] ?? [],
      });
    }),
    http.get(FILE_URL, ({ request }) => {
      const url = new URL(request.url);
      const path = url.searchParams.get('path');
      fileRequests.push(path);
      return HttpResponse.json({
        workspacePath: WORKSPACE,
        path,
        name: path?.split('/').pop() ?? 'file.ts',
        size: 13,
        updatedAt: '2026-08-07T00:00:00.000Z',
        contentType: 'text',
        content: 'export {}\n',
      });
    }),
    http.get(CHANGES_URL, () =>
      HttpResponse.json({ workspacePath: WORKSPACE, available: true, additions: 0, deletions: 0, changes: [] }),
    ),
    http.get(PATCHES_URL, () =>
      HttpResponse.json({
        workspacePath: WORKSPACE,
        available: true,
        additions: 0,
        deletions: 0,
        changes: [],
        scope: 'branch',
        patches: {},
        omittedPatches: {},
      }),
    ),
  );
  return Object.assign(fileRequests, { treeRequests });
}

/** A tree holding just one file, at any depth. */
function treeHolding(filePath: string) {
  return http.get(TREE_URL, ({ request }) => {
    const path = new URL(request.url).searchParams.get('path') ?? '';
    const rest = (path ? filePath.slice(path.length + 1) : filePath).split('/');
    const name = rest[0];
    const entryPath = path ? `${path}/${name}` : name;
    const inside = path === '' || filePath.startsWith(`${path}/`);
    return HttpResponse.json({
      workspacePath: WORKSPACE,
      path,
      available: true,
      entries: inside ? [{ name, path: entryPath, type: rest.length > 1 ? 'directory' : 'file' }] : [],
    });
  });
}

const AGENT_CHANGE = { path: 'src/agent.ts', status: 'modified', additions: 4, deletions: 1 } as const;
const AGENT_PATCH =
  'diff --git a/src/agent.ts b/src/agent.ts\nindex 1234567..abcdef0 100644\n--- a/src/agent.ts\n+++ b/src/agent.ts\n@@ -1 +1 @@\n-export {}\n+export const agent = {};\n';

function pendingChangesHandler() {
  return http.get(CHANGES_URL, () =>
    HttpResponse.json({
      workspacePath: WORKSPACE,
      available: true,
      additions: 4,
      deletions: 1,
      changes: [AGENT_CHANGE],
    }),
  );
}

/** jsdom lays nothing out, so the test says which block of lines the screen is on. */
function stubScreen() {
  const watched: { block: Element; show: (inView: boolean) => void }[] = [];
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
      observe(block: Element) {
        watched.push({ block, show: inView => this.callback([{ isIntersecting: inView }]) });
      }
      disconnect() {}
    },
  );
  return (shown: number) => act(() => watched.forEach(({ show }, at) => show(at === shown)));
}

async function openFiles(user: UserEvent) {
  await user.click(await screen.findByRole('button', { name: /^Changes(,|$)/ }));
  const showFiles = screen.queryByRole('button', { name: 'Show files' });
  if (showFiles) await user.click(showFiles);
}

async function chooseViewOption(user: UserEvent, option: string) {
  await openPropertiesMenu(user, 'View options');
  await user.click(await screen.findByRole('menuitem', { name: option }));
}

type ScopedChanges = Pick<WorkspaceChangePatches, 'changes' | 'patches'> &
  Partial<Pick<WorkspaceChangePatches, 'omittedPatches'>>;

function patchesHandler(byScope: Record<WorkspaceChangesScope, ScopedChanges>) {
  return http.get(PATCHES_URL, ({ request }) => {
    const scope = new URL(request.url).searchParams.get('scope') === 'uncommitted' ? 'uncommitted' : 'branch';
    const { changes, patches, omittedPatches = {} } = byScope[scope];
    return HttpResponse.json({
      workspacePath: WORKSPACE,
      available: true,
      additions: changes.reduce((sum, change) => sum + (change.additions ?? 0), 0),
      deletions: changes.reduce((sum, change) => sum + (change.deletions ?? 0), 0),
      changes,
      scope,
      patches,
      omittedPatches,
    } satisfies WorkspaceChangePatches);
  });
}

function diffText(panel: HTMLElement) {
  return Array.from(
    panel.querySelectorAll('diffs-container'),
    container => container.shadowRoot?.textContent ?? '',
  ).join('\n');
}

function diffLayoutOf(panel: HTMLElement) {
  return panel
    .querySelector('diffs-container')
    ?.shadowRoot?.querySelector('pre[data-diff-type]')
    ?.getAttribute('data-diff-type');
}

const AGENT_AT_WORK: ChatTranscriptApi = {
  transcript: initialTranscript,
  busy: true,
  phase: 'working',
  initializing: false,
  loadingHistory: false,
  initialHistoryReady: true,
  localUser: () => '',
  failLocalUser: () => {},
  reset: () => {},
  resolvePrompt: () => {},
  clearPending: () => {},
  pushNotice: () => {},
  loadMore: { hasMore: false, isLoading: false },
};

const EDITING_EVENTS: Extract<Parameters<typeof transcriptReducer>[1], { type: 'event' }>['event'][] = [
  { type: 'agent_start' },
  {
    type: 'message_start',
    message: {
      id: 'reply',
      role: 'assistant',
      createdAt: new Date(0),
      content: { format: 2, parts: [{ type: 'text', text: 'On it.' }] },
    },
  },
  {
    type: 'tool_start',
    toolCallId: 'write',
    toolName: 'write_file',
    args: { path: `${ROOT_PATH}/README.md`, content: '# Edited' },
  },
];

const AGENT_EDITING: ChatTranscriptApi = {
  ...AGENT_AT_WORK,
  transcript: EDITING_EVENTS.reduce(
    (state, event) => transcriptReducer(state, { type: 'event', event }),
    initialTranscript,
  ),
};

afterEach(() => vi.unstubAllGlobals());

describe('SessionWorkspace', () => {
  describe('when a file preview needs syntax highlighting', () => {
    it.each([typescriptFile, htmlFile])('renders $path as safe text and then colors its tokens', async file => {
      installHandlers();
      server.use(
        treeHolding(file.path),
        http.get(FILE_URL, () => HttpResponse.json(file)),
      );
      const user = userEvent.setup();
      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await openFiles(user);
      if (file.path.startsWith('src/')) await user.click(await screen.findByRole('treeitem', { name: /^src/ }));
      await user.click(await screen.findByText(file.name));

      const viewer = await screen.findByLabelText('Workspace file viewer');
      await waitFor(() => expect(viewer.querySelector('pre')?.textContent).toBe(file.content));
      expect(viewer.querySelector('script')).toBeNull();
      // Tokens carry `syntax-*` role classes; colors come from theme CSS, not inline styles.
      await waitFor(() => expect(viewer.querySelector('pre span[class^="syntax-"]')).not.toBeNull());
      expect(viewer.querySelector('pre [data-line] [style]')).toBeNull();
      expect(viewer.querySelector('pre')?.textContent).toBe(file.content);
      expect(viewer.querySelector('script')).toBeNull();
    });

    it('draws only the lines near the screen of a file too large to color', async () => {
      const scrollToBlock = stubScreen();
      installHandlers();
      server.use(
        treeHolding(largeTypescriptFile.path),
        http.get(FILE_URL, () => HttpResponse.json(largeTypescriptFile)),
      );
      const user = userEvent.setup();
      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await openFiles(user);
      await user.click(await screen.findByRole('treeitem', { name: /^src/ }));
      await user.click(await screen.findByText(largeTypescriptFile.name));

      const viewer = await screen.findByLabelText('Workspace file viewer');
      const shownLines = () => Array.from(viewer.querySelectorAll('[data-line]'), line => line.textContent);
      const fileLines = `${largeTypescriptFile.content}`.split('\n').map(line => `${line}\n`);
      await waitFor(() => expect(viewer.querySelector('pre')).toBeInTheDocument());

      scrollToBlock(0);
      expect(shownLines()).toEqual(fileLines.slice(0, 64));

      scrollToBlock(10);
      expect(shownLines()).toEqual(fileLines.slice(640, 704));
    });

    it('shows unknown languages as literal plain text', async () => {
      installHandlers();
      server.use(
        treeHolding(unknownLanguageFile.path),
        http.get(FILE_URL, () => HttpResponse.json(unknownLanguageFile)),
      );
      const user = userEvent.setup();
      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await openFiles(user);
      await user.click(await screen.findByText(unknownLanguageFile.name));

      const viewer = await screen.findByLabelText('Workspace file viewer');
      await waitFor(() => expect(viewer.querySelector('pre')?.textContent).toBe(unknownLanguageFile.content));
      expect(viewer.querySelector('script')).toBeNull();
      expect(viewer.querySelector('pre [data-line] [style]')).toBeNull();
    });

    it('marks the lines the branch added to it', async () => {
      installHandlers();
      server.use(
        http.get(FILE_URL, () =>
          HttpResponse.json({
            ...typescriptFile,
            path: AGENT_CHANGE.path,
            content: 'export const agent = {};\nexport const kept = 1;\n',
          }),
        ),
        patchesHandler({
          branch: { changes: [AGENT_CHANGE], patches: { [AGENT_CHANGE.path]: AGENT_PATCH } },
          uncommitted: { changes: [], patches: {} },
        }),
      );
      const user = userEvent.setup();
      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await openFiles(user);
      await user.click(await screen.findByRole('treeitem', { name: /^src/ }));
      await user.click(await screen.findByRole('treeitem', { name: /agent\.ts/ }));

      const viewer = await screen.findByLabelText('Workspace file viewer');
      const added = () => Array.from(viewer.querySelectorAll('[data-line="added"]'), line => line.textContent);
      await waitFor(() => expect(added()).toEqual(['export const agent = {};\n']));
      expect(viewer).toHaveTextContent('export const kept = 1;');
    });

    it('still renders markdown as a document', async () => {
      installHandlers();
      server.use(http.get(FILE_URL, () => HttpResponse.json(markdownFile)));
      const user = userEvent.setup();
      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await openFiles(user);
      await user.click(await screen.findByText('README.md'));

      const viewer = await screen.findByLabelText('Workspace file viewer');
      expect(await within(viewer).findByRole('heading', { name: 'Workspace notes' })).toBeInTheDocument();
      expect(viewer.querySelector('pre')).toBeNull();
    });

    it('joins the lines of a markdown file cut at a column width', async () => {
      installHandlers();
      const content = 'Read the whole diff before\nwriting a comment.\n';
      server.use(http.get(FILE_URL, () => HttpResponse.json({ ...markdownFile, content })));
      const user = userEvent.setup();
      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await openFiles(user);
      await user.click(await screen.findByText('README.md'));

      const viewer = await screen.findByLabelText('Workspace file viewer');
      const paragraph = await within(viewer).findByText(/Read the whole diff before/);
      expect(paragraph.querySelector('br')).toBeNull();
    });

    it('keeps unsupported files out of the code renderer', async () => {
      installHandlers();
      server.use(
        treeHolding(unsupportedFile.path),
        http.get(FILE_URL, () => HttpResponse.json(unsupportedFile)),
      );
      const user = userEvent.setup();
      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await openFiles(user);
      await user.click(await screen.findByText(unsupportedFile.name));

      const viewer = await screen.findByLabelText('Workspace file viewer');
      expect(await within(viewer).findByText("This file type can't be shown as text")).toBeInTheDocument();
      expect(viewer.querySelector('pre')).toBeNull();
    });
  });

  describe('when the sandbox is asleep and the overview may not read changes', () => {
    it('reads the changes in place when asked, without leaving the overview', async () => {
      installHandlers();
      server.use(pendingChangesHandler());
      const user = userEvent.setup();
      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} readsChanges={false} />);

      await user.click(await screen.findByRole('button', { name: 'Show changes' }));

      expect(await screen.findByRole('button', { name: 'Changes, 1 file' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Back to overview' })).not.toBeInTheDocument();
    });
  });

  describe('when the viewer moves between the overview and a view by keyboard', () => {
    it('takes focus into the changes, and returns it to the row that opened them from the files', async () => {
      installHandlers();
      server.use(pendingChangesHandler());
      const user = userEvent.setup();
      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);

      (await screen.findByRole('button', { name: 'Changes, 1 file' })).focus();
      await user.keyboard('{Enter}');
      expect(screen.getByRole('button', { name: 'Back to overview' })).toHaveFocus();

      screen.getByRole('button', { name: 'Show files' }).focus();
      await user.keyboard('{Enter}');
      expect(await screen.findByText('README.md')).toBeInTheDocument();

      screen.getByRole('button', { name: 'Back to overview' }).focus();
      await user.keyboard('{Enter}');
      expect(await screen.findByRole('button', { name: 'Changes, 1 file' })).toHaveFocus();
    });
  });

  describe('given a branch without changes', () => {
    it('opens the files from the Changes row, leaving the empty diff one button away', async () => {
      installHandlers();
      const user = userEvent.setup();
      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);

      await user.click(await screen.findByRole('button', { name: 'Changes, 0 files' }));

      expect(await screen.findByText('README.md')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Show changes' }));
      expect(within(await screen.findByTestId('workspace-changes-panel')).getByText('No changes')).toBeInTheDocument();
    });
  });

  describe('given an agent at work on a branch with changes', () => {
    const openWorkspaceWhile = async (chat: ChatTranscriptApi) => {
      installHandlers();
      server.use(
        pendingChangesHandler(),
        patchesHandler({
          branch: { changes: [AGENT_CHANGE], patches: { [AGENT_CHANGE.path]: AGENT_PATCH } },
          uncommitted: { changes: [], patches: {} },
        }),
      );
      renderWithProviders(
        <ChatTranscriptContext.Provider value={chat}>
          <OpenSessionWorkspace workspacePath={WORKSPACE} />
        </ChatTranscriptContext.Provider>,
      );
      await userEvent.setup().click(await screen.findByRole('button', { name: 'Changes, 1 file' }));
    };

    it('opens the changes while the agent has edited nothing yet', async () => {
      await openWorkspaceWhile(AGENT_AT_WORK);

      const changesPanel = await screen.findByTestId('workspace-changes-panel');
      await waitFor(() => expect(diffText(changesPanel)).toContain('export const agent = {};'));
    });

    it('opens the files once the agent edits, to follow it', async () => {
      await openWorkspaceWhile(AGENT_EDITING);

      expect(await screen.findByRole('button', { name: 'Unfollow' })).toBeInTheDocument();
      expect(screen.queryByTestId('workspace-changes-panel')).not.toBeInTheDocument();
    });
  });

  describe('given a reader in the files while the agent works', () => {
    const workspaceWith = (chat: ChatTranscriptApi) => (
      <ChatTranscriptContext.Provider value={chat}>
        <OpenSessionWorkspace workspacePath={WORKSPACE} />
      </ChatTranscriptContext.Provider>
    );

    const openFileViewer = () => screen.getByRole('region', { name: 'Workspace file viewer' });

    it('keeps the search open when the agent starts an edit, and goes to the edit once it closes', async () => {
      installHandlers();
      const user = userEvent.setup();
      const { rerender } = renderWithProviders(workspaceWith(AGENT_AT_WORK));
      await openFiles(user);
      await user.click(await screen.findByRole('button', { name: 'Go to file' }));
      const search = await screen.findByRole('combobox', { name: 'Go to file' });

      rerender(workspaceWith(AGENT_EDITING));

      expect(search).toBeInTheDocument();
      expect(search).toHaveFocus();
      await user.keyboard('{Escape}');
      await waitFor(() => expect(openFileViewer()).toHaveTextContent('# Edited'));
    });

    it('leaves the reader where they scrolled to between two runs', async () => {
      installHandlers();
      const user = userEvent.setup();
      const { rerender } = renderWithProviders(workspaceWith(AGENT_EDITING));
      await openFiles(user);
      await waitFor(() => expect(openFileViewer()).toHaveTextContent('# Edited'));
      rerender(workspaceWith({ ...AGENT_EDITING, busy: false }));

      fireEvent.wheel(within(openFileViewer()).getByText(/Edited/), { deltaY: 40 });
      rerender(workspaceWith(AGENT_EDITING));

      expect(await screen.findByRole('button', { name: 'Follow' })).toBeInTheDocument();
    });
  });

  describe('when browsing the session files', () => {
    it('reads nothing from the sandbox until the files view opens, then one folder at a time', async () => {
      const { treeRequests } = installHandlers();
      const user = userEvent.setup();

      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await screen.findByRole('button', { name: /^Changes/ });
      expect(treeRequests).toEqual([]);

      await openFiles(user);
      expect(await screen.findByText('README.md')).toBeInTheDocument();
      expect(screen.queryByText('agent.ts')).not.toBeInTheDocument();
      expect(treeRequests).toEqual(['']);

      await user.click(screen.getByRole('treeitem', { name: /^src/ }));
      expect(await screen.findByText('agent.ts')).toBeInTheDocument();
      expect(treeRequests).toEqual(['', 'src']);
    });

    it('hides dotfiles and dot-folders until the viewer shows them, even after opening a file', async () => {
      installHandlers();
      server.use(
        http.get(TREE_URL, ({ request }) => {
          const path = new URL(request.url).searchParams.get('path') ?? '';
          const entries =
            path === ''
              ? [
                  { name: '.github', path: '.github', type: 'directory' },
                  { name: '.env.example', path: '.env.example', type: 'file' },
                  { name: 'README.md', path: 'README.md', type: 'file' },
                ]
              : [];
          return HttpResponse.json({ workspacePath: WORKSPACE, path, available: true, entries });
        }),
      );
      const user = userEvent.setup();
      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await openFiles(user);
      await screen.findByText('README.md');
      expect(screen.queryByText('.github')).not.toBeInTheDocument();
      expect(screen.queryByText('.env.example')).not.toBeInTheDocument();

      await chooseViewOption(user, 'Show hidden files');
      expect(await screen.findByText('.github')).toBeInTheDocument();
      expect(screen.getByText('.env.example')).toBeInTheDocument();

      await user.click(screen.getByText('README.md'));
      await user.click(await screen.findByRole('button', { name: 'Back to files' }));
      expect(await screen.findByText('.github')).toBeInTheDocument();

      await chooseViewOption(user, 'Hide hidden files');
      expect(screen.queryByText('.github')).not.toBeInTheDocument();
    });

    it('shows where symlinks point and opens a linked folder at its target', async () => {
      installHandlers();
      const requested: string[] = [];
      server.use(
        http.get(TREE_URL, ({ request }) => {
          const path = new URL(request.url).searchParams.get('path') ?? '';
          requested.push(path);
          const listings: Record<string, object[]> = {
            '': [
              {
                name: 'docs',
                path: 'docs',
                type: 'directory',
                symlinkTarget: 'packages/docs',
                linkedPath: 'packages/docs',
              },
              { name: 'packages', path: 'packages', type: 'directory' },
              {
                name: 'CLAUDE.md',
                path: 'CLAUDE.md',
                type: 'file',
                symlinkTarget: 'AGENTS.md',
                linkedPath: 'AGENTS.md',
              },
            ],
            packages: [{ name: 'docs', path: 'packages/docs', type: 'directory' }],
            'packages/docs': [{ name: 'guide.md', path: 'packages/docs/guide.md', type: 'file' }],
          };
          return HttpResponse.json({ workspacePath: WORKSPACE, path, available: true, entries: listings[path] ?? [] });
        }),
      );
      const user = userEvent.setup();
      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await openFiles(user);

      expect(await screen.findByText('→ AGENTS.md')).toBeInTheDocument();
      expect(screen.getByText('→ packages/docs')).toBeInTheDocument();

      await user.click(screen.getByText('docs'));
      expect(await screen.findByText('guide.md')).toBeInTheDocument();
      expect(requested).toEqual(['', 'packages', 'packages/docs']);
    });

    it('keeps the keyboard on a folder whose row grows to the only folder inside it', async () => {
      installHandlers();
      server.use(treeHolding('packages/react/index.ts'));
      const user = userEvent.setup();
      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await openFiles(user);
      const folder = await screen.findByRole('treeitem', { name: /^packages/ });
      act(() => folder.focus());

      await user.keyboard('{ArrowRight}');

      await screen.findByText('index.ts');
      const grown = screen.getByRole('treeitem', { name: /packages\/react/ });
      expect(grown).toHaveFocus();
    });

    it('refetches every open folder on refresh', async () => {
      const { treeRequests } = installHandlers();
      const user = userEvent.setup();
      const { client } = renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await openFiles(user);
      await user.click(await screen.findByRole('treeitem', { name: /^src/ }));
      await screen.findByText('agent.ts');

      await chooseViewOption(user, 'Refresh');

      await waitFor(() => expect(treeRequests.toSorted()).toEqual(['', '', 'src', 'src']));
      await waitForMutationsIdle(client);
    });

    it('refreshes the selected file and preserves the expanded folder', async () => {
      const fileRequests = installHandlers();
      const user = userEvent.setup();
      const { client } = renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await openFiles(user);

      await user.click(await screen.findByRole('treeitem', { name: /^src/ }));
      await user.click(await screen.findByText('agent.ts'));

      const viewer = await screen.findByLabelText('Workspace file viewer');
      expect(viewer).toHaveTextContent('export {}');
      expect([...fileRequests]).toEqual(['src/agent.ts']);

      await chooseViewOption(user, 'Refresh');
      await waitFor(() => expect(fileRequests).toHaveLength(2));
      await waitForMutationsIdle(client);
      await user.click(screen.getByRole('button', { name: 'Back to files' }));

      expect(screen.getByRole('treeitem', { name: /^src/ })).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByText('agent.ts')).toBeInTheDocument();
    });

    it('starts the sandbox only when asked, then lists its files', async () => {
      installHandlers();
      let running = false;
      const starts: string[] = [];
      server.use(
        http.get(TREE_URL, () =>
          HttpResponse.json(
            running
              ? {
                  workspacePath: WORKSPACE,
                  path: '',
                  available: true,
                  entries: [{ name: 'README.md', path: 'README.md', type: 'file' }],
                }
              : { workspacePath: WORKSPACE, path: '', available: false, reason: 'unsupported', entries: [] },
          ),
        ),
        http.post(`${TEST_BASE_URL}/web/user-sessions/:sessionId/sandbox/start`, ({ params }) => {
          starts.push(String(params.sessionId));
          running = true;
          return HttpResponse.json({ started: true });
        }),
      );
      const user = userEvent.setup();

      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await openFiles(user);

      expect(await screen.findByText('Wake the sandbox to read its files.')).toBeInTheDocument();
      expect(starts).toEqual([]);

      await user.click(screen.getByRole('button', { name: 'Wake sandbox' }));

      expect(await screen.findByText('README.md')).toBeInTheDocument();
      expect(starts).toEqual([WORKSPACE]);
    });

    it('reads the files again without starting the sandbox when it could not be reached', async () => {
      installHandlers();
      let reachable = false;
      const starts: string[] = [];
      server.use(
        http.get(TREE_URL, () =>
          HttpResponse.json(
            reachable
              ? {
                  workspacePath: WORKSPACE,
                  path: '',
                  available: true,
                  entries: [{ name: 'README.md', path: 'README.md', type: 'file' }],
                }
              : { workspacePath: WORKSPACE, path: '', available: false, reason: 'attach-failed', entries: [] },
          ),
        ),
        http.post(`${TEST_BASE_URL}/web/user-sessions/:sessionId/sandbox/start`, ({ params }) => {
          starts.push(String(params.sessionId));
          return HttpResponse.json({ started: true });
        }),
      );
      const user = userEvent.setup();

      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await openFiles(user);
      expect(await screen.findByText("Couldn't reach the sandbox.")).toBeInTheDocument();

      reachable = true;
      await user.click(screen.getByRole('button', { name: 'Try again' }));

      expect(await screen.findByText('README.md')).toBeInTheDocument();
      expect(starts).toEqual([]);
    });

    it('shows why the sandbox could not start', async () => {
      installHandlers();
      server.use(
        http.get(TREE_URL, () =>
          HttpResponse.json({ workspacePath: WORKSPACE, path: '', available: false, entries: [] }),
        ),
        http.post(`${TEST_BASE_URL}/web/user-sessions/:sessionId/sandbox/start`, () =>
          HttpResponse.json({ error: 'setup failed' }, { status: 500 }),
        ),
      );
      const user = userEvent.setup();

      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await openFiles(user);
      await user.click(await screen.findByRole('button', { name: 'Wake sandbox' }));

      expect(await screen.findByText('setup failed')).toBeInTheDocument();
    });

    it('shows a folder the server refuses as an error inside that folder', async () => {
      installHandlers();
      server.use(
        http.get(TREE_URL, ({ request }) => {
          const path = new URL(request.url).searchParams.get('path') ?? '';
          return path === 'src'
            ? HttpResponse.json({ error: 'Path is not available in this session' }, { status: 403 })
            : HttpResponse.json({ workspacePath: WORKSPACE, path, available: true, entries: TREE[path] ?? [] });
        }),
      );
      const user = userEvent.setup();

      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await openFiles(user);
      await user.click(await screen.findByRole('treeitem', { name: /^src/ }));

      expect(await screen.findByText(/not available in this session/)).toBeInTheDocument();
      expect(screen.getByText('README.md')).toBeInTheDocument();
    });
  });

  describe('when the workspace has pending changes', () => {
    it('stacks the diff of every changed file and says why a file has none', async () => {
      installHandlers();
      const generated = { path: 'src/generated.json', status: 'untracked', additions: 90_000, deletions: 0 } as const;
      const vendored = { path: 'vendor/bundle.js', status: 'untracked', additions: 12, deletions: 0 } as const;
      const conflicted = { path: 'src/merge.ts', status: 'conflicted' } as const;
      server.use(
        pendingChangesHandler(),
        patchesHandler({
          branch: {
            changes: [AGENT_CHANGE, generated, vendored, conflicted],
            patches: { [AGENT_CHANGE.path]: AGENT_PATCH },
            omittedPatches: { [generated.path]: 'file-too-large', [vendored.path]: 'total-too-large' },
          },
          uncommitted: { changes: [], patches: {} },
        }),
      );
      const user = userEvent.setup();

      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);

      const changesButton = await screen.findByRole('button', { name: /^Changes, \d/ });
      expect(changesButton).toHaveAccessibleDescription(/4 additions and 1 deletion$/);
      await user.click(changesButton);

      const changesPanel = await screen.findByTestId('workspace-changes-panel');
      await waitFor(() => expect(diffText(changesPanel)).toContain('export const agent = {};'));
      expect(within(changesPanel).getByText('Diff too large to show')).toBeInTheDocument();
      expect(within(changesPanel).getByText('Too many changes to show')).toBeInTheDocument();
      expect(within(changesPanel).getByText('Diff unavailable')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Jump to file, 4 files' })).toBeInTheDocument();
    });

    it('shows a moved file with where it came from instead of an empty diff', async () => {
      installHandlers();
      const moved = {
        path: 'src/agents/helper.ts',
        previousPath: 'src/helper.ts',
        status: 'renamed',
        additions: 0,
        deletions: 0,
      } as const;
      const movedPatch =
        'diff --git a/src/helper.ts b/src/agents/helper.ts\nsimilarity index 100%\nrename from src/helper.ts\nrename to src/agents/helper.ts\n';
      server.use(
        pendingChangesHandler(),
        patchesHandler({
          branch: {
            changes: [AGENT_CHANGE, moved],
            patches: { [AGENT_CHANGE.path]: AGENT_PATCH, [moved.path]: movedPatch },
          },
          uncommitted: { changes: [], patches: {} },
        }),
      );
      const user = userEvent.setup();

      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await user.click(await screen.findByRole('button', { name: /Changes/ }));
      const changesPanel = await screen.findByTestId('workspace-changes-panel');

      expect((await within(changesPanel).findByText('from')).parentElement).toHaveTextContent('from src/helper.ts');
      expect(within(changesPanel).getByRole('img', { name: 'Renamed' })).toBeInTheDocument();
      expect(within(changesPanel).queryByText('+0')).not.toBeInTheDocument();
      expect(within(changesPanel).queryByRole('button', { name: /helper\.ts/ })).not.toBeInTheDocument();
      await waitFor(() => expect(changesPanel.querySelectorAll('diffs-container')).toHaveLength(1));
    });

    it('shows a permission change that edits no lines', async () => {
      installHandlers();
      const script = { path: 'bin/run.sh', status: 'modified', additions: 0, deletions: 0 } as const;
      const scriptPatch = 'diff --git a/bin/run.sh b/bin/run.sh\nold mode 100644\nnew mode 100755\n';
      server.use(
        pendingChangesHandler(),
        patchesHandler({
          branch: {
            changes: [AGENT_CHANGE, script],
            patches: { [AGENT_CHANGE.path]: AGENT_PATCH, [script.path]: scriptPatch },
          },
          uncommitted: { changes: [], patches: {} },
        }),
      );
      const user = userEvent.setup();

      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await user.click(await screen.findByRole('button', { name: /Changes/ }));
      const changesPanel = await screen.findByTestId('workspace-changes-panel');

      expect(await within(changesPanel).findByText('new mode 100755')).toBeInTheDocument();
      expect(within(changesPanel).getByRole('button', { name: /bin\/run\.sh/, expanded: true })).toBeInTheDocument();
    });

    it('says a file named constructor has no diff instead of reading one off the response object', async () => {
      installHandlers();
      const constructorFile = { path: 'constructor', status: 'modified', additions: 1, deletions: 0 } as const;
      server.use(
        pendingChangesHandler(),
        patchesHandler({
          branch: { changes: [AGENT_CHANGE, constructorFile], patches: { [AGENT_CHANGE.path]: AGENT_PATCH } },
          uncommitted: { changes: [], patches: {} },
        }),
      );
      const user = userEvent.setup();

      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await user.click(await screen.findByRole('button', { name: /Changes/ }));
      const changesPanel = await screen.findByTestId('workspace-changes-panel');

      expect(await within(changesPanel).findByText('Diff unavailable')).toBeInTheDocument();
    });

    it('keeps showing only uncommitted work, once chosen, across a look at the files', async () => {
      installHandlers();
      const notes = { path: 'NOTES.md', status: 'untracked', additions: 1, deletions: 0 } as const;
      const notesPatch =
        'diff --git a/NOTES.md b/NOTES.md\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/NOTES.md\n@@ -0,0 +1 @@\n+draft notes\n';
      server.use(
        pendingChangesHandler(),
        patchesHandler({
          branch: {
            changes: [AGENT_CHANGE, notes],
            patches: { [AGENT_CHANGE.path]: AGENT_PATCH, [notes.path]: notesPatch },
          },
          uncommitted: { changes: [notes], patches: { [notes.path]: notesPatch } },
        }),
      );
      const user = userEvent.setup();

      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await user.click(await screen.findByRole('button', { name: /Changes/ }));
      const changesPanel = await screen.findByTestId('workspace-changes-panel');
      await waitFor(() => expect(diffText(changesPanel)).toContain('export const agent = {};'));

      await user.click(screen.getByRole('button', { name: 'Branch changes' }));
      await user.click(await screen.findByRole('menuitemradio', { name: 'Uncommitted changes' }));

      await waitFor(() => expect(diffText(changesPanel)).toContain('draft notes'));
      expect(diffText(changesPanel)).not.toContain('export const agent = {};');
      expect(screen.getByRole('button', { name: 'Jump to file, 1 file' })).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Show files' }));
      await user.click(await screen.findByRole('button', { name: 'Show changes' }));

      const returnedPanel = await screen.findByTestId('workspace-changes-panel');
      expect(screen.getByRole('button', { name: 'Uncommitted changes' })).toBeInTheDocument();
      await waitFor(() => expect(diffText(returnedPanel)).toContain('draft notes'));
      expect(diffText(returnedPanel)).not.toContain('export const agent = {};');
    });

    it('opens the branch changes the overview counts, even after uncommitted work was shown', async () => {
      installHandlers();
      const notes = { path: 'NOTES.md', status: 'untracked', additions: 1, deletions: 0 } as const;
      const notesPatch =
        'diff --git a/NOTES.md b/NOTES.md\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/NOTES.md\n@@ -0,0 +1 @@\n+draft notes\n';
      server.use(
        pendingChangesHandler(),
        patchesHandler({
          branch: { changes: [AGENT_CHANGE], patches: { [AGENT_CHANGE.path]: AGENT_PATCH } },
          uncommitted: { changes: [notes], patches: { [notes.path]: notesPatch } },
        }),
      );
      const user = userEvent.setup();

      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await user.click(await screen.findByRole('button', { name: 'Changes, 1 file' }));
      const changesPanel = await screen.findByTestId('workspace-changes-panel');
      await user.click(screen.getByRole('button', { name: 'Branch changes' }));
      await user.click(await screen.findByRole('menuitemradio', { name: 'Uncommitted changes' }));
      await waitFor(() => expect(diffText(changesPanel)).toContain('draft notes'));

      await user.click(screen.getByRole('button', { name: 'Back to overview' }));
      await user.click(await screen.findByRole('button', { name: 'Changes, 1 file' }));

      const reopenedPanel = await screen.findByTestId('workspace-changes-panel');
      expect(screen.getByRole('button', { name: 'Branch changes' })).toBeInTheDocument();
      await waitFor(() => expect(diffText(reopenedPanel)).toContain('export const agent = {};'));
      expect(diffText(reopenedPanel)).not.toContain('draft notes');
    });

    it('does not present cached change totals after a refresh fails', async () => {
      installHandlers();
      server.use(
        pendingChangesHandler(),
        patchesHandler({
          branch: { changes: [AGENT_CHANGE], patches: { [AGENT_CHANGE.path]: AGENT_PATCH } },
          uncommitted: { changes: [], patches: {} },
        }),
      );
      const user = userEvent.setup();

      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      const changesButton = await screen.findByRole('button', { name: /^Changes, \d/ });
      await user.click(changesButton);
      const changesPanel = await screen.findByTestId('workspace-changes-panel');
      await screen.findByRole('button', { name: 'Jump to file, 1 file' });

      server.use(
        http.get(CHANGES_URL, () => HttpResponse.json({ error: 'Unable to read changes' }, { status: 500 })),
        http.get(PATCHES_URL, () => HttpResponse.json({ error: 'Unable to read changes' }, { status: 500 })),
      );
      await chooseViewOption(user, 'Refresh');
      await screen.findByText('Unable to read changes');
      expect(screen.queryByRole('button', { name: /^Jump to file/ })).not.toBeInTheDocument();
      expect(screen.queryByText('+4')).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Back to overview' }));

      expect(await screen.findByText('Changes unavailable')).toBeInTheDocument();
      expect(screen.queryByText('+4')).not.toBeInTheDocument();

      server.use(http.get(CHANGES_URL, () => new Promise<never>(() => {})));
      await user.click(screen.getByRole('button', { name: 'Try again' }));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Try again' })).toHaveAttribute('aria-busy', 'true'),
      );
    });

    it('remembers the diff layout picked from the options menu', async () => {
      installHandlers();
      server.use(
        pendingChangesHandler(),
        patchesHandler({
          branch: { changes: [AGENT_CHANGE], patches: { [AGENT_CHANGE.path]: AGENT_PATCH } },
          uncommitted: { changes: [], patches: {} },
        }),
      );
      const user = userEvent.setup();
      const openChanges = async () => {
        await user.click(await screen.findByRole('button', { name: /Changes/ }));
        const changesPanel = await screen.findByTestId('workspace-changes-panel');
        await waitFor(() => expect(diffText(changesPanel)).toContain('export const agent = {};'));
        return changesPanel;
      };

      const { unmount } = renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      const changesPanel = await openChanges();
      expect(diffLayoutOf(changesPanel)).toBe('single');

      await openPropertySubmenu(user, 'View options', 'Diff layout');
      await user.click(screen.getByRole('menuitemradio', { name: 'Split' }));
      await waitFor(() => expect(diffLayoutOf(changesPanel)).toBe('split'));
      await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());

      unmount();
      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      expect(diffLayoutOf(await openChanges())).toBe('split');
    });
  });

  describe('when the session workspace cannot be read', () => {
    it.each([
      // A server that predates `reason` meant the sandbox wasn't running.
      [undefined, "The sandbox isn't running.", 'Wake sandbox'],
      ['not-started', "The sandbox isn't running.", 'Wake sandbox'],
      ['unsupported', 'Wake the sandbox to read its files.', 'Wake sandbox'],
      // The read failed on a sandbox that may be up, so reading again comes before starting it.
      ['attach-failed', "Couldn't reach the sandbox.", 'Try again'],
      // Starting a session whose VM is gone provisions a new one.
      ['gone', 'The sandbox no longer exists.', 'Start a new sandbox'],
    ] as const)('says why on the card, which opens nothing (%s)', async (reason, message, action) => {
      installHandlers();
      // Changes are the live-VM-backed surface: the server reports
      // `available: false` when it can't read the session's checkout without
      // starting its sandbox (nothing is ever provisioned by browsing).
      const unavailable = { workspacePath: WORKSPACE, available: false, ...(reason ? { reason } : {}), changes: [] };
      server.use(
        http.get(CHANGES_URL, () => HttpResponse.json(unavailable satisfies WorkspaceChanges)),
        http.get(PATCHES_URL, () =>
          HttpResponse.json({
            ...unavailable,
            scope: 'branch',
            patches: {},
            omittedPatches: {},
          } satisfies WorkspaceChangePatches),
        ),
      );

      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);

      expect(await screen.findByText(message)).toBeInTheDocument();
      const card = within(screen.getByRole('region', { name: 'Workspace' }));
      expect(card.getByText('Changes unavailable')).toBeInTheDocument();
      expect(card.getAllByRole('button').map(button => button.textContent)).toEqual([action]);
    });

    it('shows the error of a failed read on the card, which opens nothing until reading again works', async () => {
      installHandlers();
      const failure = 'onStart hook failed: Organization API keys cannot mint GitHub installation tokens';
      server.use(http.get(CHANGES_URL, () => HttpResponse.json({ error: failure }, { status: 500 })));
      const user = userEvent.setup();

      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      expect(await screen.findByText(failure)).toBeInTheDocument();
      const card = within(screen.getByRole('region', { name: 'Workspace' }));
      expect(card.getByText('Changes unavailable')).toBeInTheDocument();
      expect(card.getAllByRole('button').map(button => button.textContent)).toEqual(['Try again']);

      let answer = () => {};
      const answered = new Promise<void>(resolve => {
        answer = resolve;
      });
      server.use(
        http.get(CHANGES_URL, async () => {
          await answered;
          return HttpResponse.json({
            workspacePath: WORKSPACE,
            available: true,
            additions: 0,
            deletions: 0,
            changes: [],
          } satisfies WorkspaceChanges);
        }),
      );
      await user.click(card.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByRole('button', { name: 'Changes, loading' })).toBeInTheDocument();
      answer();

      expect(await screen.findByRole('button', { name: 'Changes, 0 files' })).toBeEnabled();
      expect(screen.queryByText(failure)).not.toBeInTheDocument();
    });

    it('reads the changes again on Try again even where the overview may not read them by itself', async () => {
      installHandlers();
      server.use(http.get(CHANGES_URL, () => HttpResponse.json({ error: 'No sandbox' }, { status: 500 })));
      const user = userEvent.setup();
      const { rerender } = renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await screen.findByText('No sandbox');
      rerender(<OpenSessionWorkspace workspacePath={WORKSPACE} readsChanges={false} />);
      server.use(pendingChangesHandler());

      await user.click(screen.getByRole('button', { name: 'Try again' }));

      expect(await screen.findByRole('button', { name: 'Changes, 1 file' })).toBeInTheDocument();
    });

    it.each([
      ['Try again', 'attach-failed'],
      ['Wake sandbox', 'not-started'],
    ] as const)(
      'reads the changes after %s even where the overview may not read them by itself',
      async (name, reason) => {
        installHandlers();
        server.use(
          http.get(CHANGES_URL, () =>
            HttpResponse.json({
              workspacePath: WORKSPACE,
              available: false,
              reason,
              changes: [],
            } satisfies WorkspaceChanges),
          ),
          http.post(`${TEST_BASE_URL}/web/user-sessions/:sessionId/sandbox/start`, () =>
            HttpResponse.json({ started: true }),
          ),
        );
        const user = userEvent.setup();
        const { rerender } = renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
        const action = await screen.findByRole('button', { name });
        rerender(<OpenSessionWorkspace workspacePath={WORKSPACE} readsChanges={false} />);
        server.use(pendingChangesHandler());

        await user.click(action);

        expect(await screen.findByRole('button', { name: 'Changes, 1 file' })).toBeInTheDocument();
      },
    );

    it('keeps saying why the sandbox did not start where the overview may not read changes by itself', async () => {
      installHandlers();
      server.use(
        http.get(CHANGES_URL, () =>
          HttpResponse.json({
            workspacePath: WORKSPACE,
            available: false,
            reason: 'not-started',
            changes: [],
          } satisfies WorkspaceChanges),
        ),
      );
      const user = userEvent.setup();
      const { client, rerender } = renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      const wake = await screen.findByRole('button', { name: 'Wake sandbox' });
      rerender(<OpenSessionWorkspace workspacePath={WORKSPACE} readsChanges={false} />);
      server.use(
        http.get(CHANGES_URL, () => HttpResponse.json({ error: 'No sandbox' }, { status: 500 })),
        http.post(`${TEST_BASE_URL}/web/user-sessions/:sessionId/sandbox/start`, async () => {
          await delay(100);
          return HttpResponse.json({ error: 'Invalid API key' }, { status: 502 });
        }),
      );

      await user.click(wake);
      await waitForMutationsIdle(client);

      expect(await screen.findByText('Invalid API key')).toBeInTheDocument();
      expect(screen.queryByText('No sandbox')).not.toBeInTheDocument();
    });

    it('takes focus back to the card when it can no longer be opened', async () => {
      installHandlers();
      server.use(http.get(CHANGES_URL, () => HttpResponse.json({ error: 'No sandbox' }, { status: 500 })));
      const user = userEvent.setup();
      const workspaceWith = (chat: ChatTranscriptApi) => (
        <ChatTranscriptContext.Provider value={chat}>
          <OpenSessionWorkspace workspacePath={WORKSPACE} />
        </ChatTranscriptContext.Provider>
      );
      const { rerender } = renderWithProviders(workspaceWith(AGENT_AT_WORK));
      await user.click(await screen.findByRole('button', { name: 'Show files' }));
      rerender(workspaceWith({ ...AGENT_AT_WORK, busy: false }));

      await user.click(await screen.findByRole('button', { name: 'Back to overview' }));

      expect(await screen.findByText('No sandbox')).toBeInTheDocument();
      expect(screen.getByRole('region', { name: 'Workspace' })).toHaveFocus();
    });

    it('leaves the focus in the composer when the card changes while someone types', async () => {
      installHandlers();
      server.use(http.get(CHANGES_URL, () => HttpResponse.json({ error: 'No sandbox' }, { status: 500 })));
      const user = userEvent.setup();
      const workspaceWith = (chat: ChatTranscriptApi) => (
        <ChatTranscriptContext.Provider value={chat}>
          <OpenSessionWorkspace workspacePath={WORKSPACE} />
          <textarea aria-label="Message" />
        </ChatTranscriptContext.Provider>
      );
      const { rerender } = renderWithProviders(workspaceWith(AGENT_AT_WORK));
      await user.click(await screen.findByRole('button', { name: 'Show files' }));
      await user.click(await screen.findByRole('button', { name: 'Back to overview' }));
      expect(await screen.findByRole('button', { name: 'Show files' })).toHaveFocus();
      const composer = screen.getByRole('textbox', { name: 'Message' });
      await user.click(composer);

      rerender(workspaceWith({ ...AGENT_AT_WORK, busy: false }));
      expect(await screen.findByText('No sandbox')).toBeInTheDocument();
      expect(composer).toHaveFocus();

      rerender(workspaceWith(AGENT_AT_WORK));
      expect(await screen.findByRole('button', { name: 'Show files' })).toBeInTheDocument();
      expect(composer).toHaveFocus();
    });

    it('still opens while the agent works, to show the file it is typing', async () => {
      installHandlers();
      server.use(
        http.get(CHANGES_URL, () =>
          HttpResponse.json({
            workspacePath: WORKSPACE,
            available: false,
            reason: 'attach-failed',
            changes: [],
          } satisfies WorkspaceChanges),
        ),
      );

      renderWithProviders(
        <ChatTranscriptContext.Provider value={AGENT_AT_WORK}>
          <OpenSessionWorkspace workspacePath={WORKSPACE} />
        </ChatTranscriptContext.Provider>,
      );

      expect(await screen.findByRole('button', { name: 'Show files' })).toBeEnabled();
    });

    it('opens again once the sandbox started from the card can be read', async () => {
      installHandlers();
      let started = false;
      server.use(
        http.get(CHANGES_URL, () =>
          HttpResponse.json(
            (started
              ? { workspacePath: WORKSPACE, available: true, additions: 0, deletions: 0, changes: [] }
              : {
                  workspacePath: WORKSPACE,
                  available: false,
                  reason: 'not-started',
                  changes: [],
                }) satisfies WorkspaceChanges,
          ),
        ),
        http.post(`${TEST_BASE_URL}/web/user-sessions/:sessionId/sandbox/start`, () => {
          started = true;
          return HttpResponse.json({ started: true });
        }),
      );
      const user = userEvent.setup();

      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await user.click(await screen.findByRole('button', { name: 'Wake sandbox' }));

      expect(await screen.findByRole('button', { name: 'Changes, 0 files' })).toBeEnabled();
      expect(screen.queryByText("The sandbox isn't running.")).not.toBeInTheDocument();
    });

    it('says on the card why the sandbox did not start', async () => {
      installHandlers();
      server.use(
        http.get(CHANGES_URL, () =>
          HttpResponse.json({
            workspacePath: WORKSPACE,
            available: false,
            reason: 'not-started',
            changes: [],
          } satisfies WorkspaceChanges),
        ),
        http.post(`${TEST_BASE_URL}/web/user-sessions/:sessionId/sandbox/start`, () =>
          HttpResponse.json({ error: 'Invalid API key' }, { status: 502 }),
        ),
      );
      const user = userEvent.setup();

      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await user.click(await screen.findByRole('button', { name: 'Wake sandbox' }));

      const card = within(screen.getByRole('region', { name: 'Workspace' }));
      expect(await card.findByText(/Invalid API key/)).toBeInTheDocument();
      expect(card.getByRole('button', { name: 'Wake sandbox' })).toBeEnabled();
    });

    it('opens the files when only git failed', async () => {
      installHandlers();
      const unreadable = {
        workspacePath: WORKSPACE,
        available: false,
        reason: 'unreadable',
        changes: [],
      } satisfies WorkspaceChanges;
      server.use(
        http.get(CHANGES_URL, () => HttpResponse.json(unreadable)),
        http.get(PATCHES_URL, () =>
          HttpResponse.json({
            ...unreadable,
            scope: 'branch',
            patches: {},
            omittedPatches: {},
          } satisfies WorkspaceChangePatches),
        ),
      );
      const user = userEvent.setup();

      renderWithProviders(<OpenSessionWorkspace workspacePath={WORKSPACE} />);
      await user.click(await screen.findByRole('button', { name: 'Show files' }));
      await user.click(await screen.findByRole('button', { name: 'Show changes' }));

      expect(await screen.findByText("Git couldn't read this workspace.")).toBeInTheDocument();
    });
  });
});
