import '@/test/inert-resize-observer';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { delay, http, HttpResponse } from 'msw';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceBrowser } from '../workspace-browser';
import type { WorkspaceBrowserProps } from '../workspace-browser';
import {
  WORKSPACE_ID,
  WORKSPACE_URL,
  docsListing,
  LOG_COUNT,
  logsListing,
  rootWithLogsListing,
  fileContents,
  mountedRootListing,
  fileSearchResponse,
  guidesListing,
  listHandler,
  readHandler,
  readResponse,
  rootListing,
  skillSearchResponse,
  skillsShHandlers,
  srcListing,
} from './fixtures/workspace';
import { server } from '@/test/msw-server';
import { renderWithProviders } from '@/test/render';

type ViewProps = Omit<WorkspaceBrowserProps, 'workspaceId' | 'activeFilePath' | 'onActiveFileChange'> & {
  initialFile?: string;
  onActiveFileChange?: (path: string | undefined) => void;
};

/** Plays the page's role: owns the active file and feeds it back to the controlled browser. */
function ControlledView({ initialFile, onActiveFileChange, ...props }: ViewProps) {
  const [activeFilePath, setActiveFilePath] = useState(initialFile);
  return (
    <WorkspaceBrowser
      workspaceId={WORKSPACE_ID}
      activeFilePath={activeFilePath}
      onActiveFileChange={path => {
        setActiveFilePath(path);
        onActiveFileChange?.(path);
      }}
      {...props}
    />
  );
}

const renderView = (props: ViewProps = {}) => renderWithProviders(<ControlledView {...props} />);

/** Distinct directory paths the tree asked for. */
function spyListedPaths(listings: Parameters<typeof listHandler>[0]) {
  const paths = new Set<string>();
  server.use(
    http.get(`${WORKSPACE_URL}/fs/list`, async ({ request }) => {
      const path = new URL(request.url).searchParams.get('path') ?? '.';
      paths.add(path);
      const listing = listings[path];
      return listing ? HttpResponse.json(listing) : HttpResponse.json({ error: 'nope' }, { status: 404 });
    }),
  );
  return paths;
}

describe('WorkspaceBrowser', () => {
  describe('when the root listing is loading', () => {
    it('shows the tree skeleton', async () => {
      server.use(
        http.get(`${WORKSPACE_URL}/fs/list`, async () => {
          await delay('infinite');
          return HttpResponse.json(rootListing);
        }),
      );

      renderView();

      expect(await screen.findByTestId('workspace-tree-skeleton')).toBeTruthy();
    });
  });

  describe('when the root listing resolves', () => {
    it('shows top-level entries without fetching nested folders', async () => {
      const paths = spyListedPaths({ '.': rootListing, src: srcListing });

      renderView();

      const tree = await screen.findByRole('tree');
      expect(await within(tree).findByRole('treeitem', { name: /^README\.md/ })).toBeTruthy();
      expect(within(tree).getByRole('treeitem', { name: /^src/ }).getAttribute('aria-expanded')).toBe('false');
      expect([...paths]).toEqual(['.']);
    });

    it('selects no file by default', async () => {
      server.use(listHandler({ '.': rootListing }));

      renderView();

      expect(await screen.findByText('Select a file')).toBeTruthy();
    });
  });

  describe('when the root listing fails', () => {
    it('shows an error state', async () => {
      server.use(http.get(`${WORKSPACE_URL}/fs/list`, () => HttpResponse.json({ error: 'boom' }, { status: 500 })));

      renderView();

      expect(await screen.findByText('Could not load files.')).toBeTruthy();
    });
  });

  describe('when a folder is expanded', () => {
    it('requests its path and shows its children', async () => {
      const paths = spyListedPaths({ '.': rootListing, src: srcListing });
      renderView();

      fireEvent.click(await screen.findByRole('treeitem', { name: /^src/ }));

      expect(await screen.findByRole('treeitem', { name: /^index\.ts/ })).toBeTruthy();
      expect(screen.getByRole('treeitem', { name: /^src/ }).getAttribute('aria-expanded')).toBe('true');
      expect([...paths]).toEqual(['.', 'src']);
    });

    it('shows a spinner next to the folder instead of skeleton rows while it loads', async () => {
      server.use(
        http.get(`${WORKSPACE_URL}/fs/list`, async ({ request }) => {
          if (new URL(request.url).searchParams.get('path') === 'src') await delay('infinite');
          return HttpResponse.json(rootListing);
        }),
      );
      renderView();

      fireEvent.click(await screen.findByRole('treeitem', { name: /^src/ }));

      const folder = screen.getByRole('treeitem', { name: /^src/ });
      expect(await within(folder).findByRole('status', { name: 'Loading src' })).toBeTruthy();
      expect(screen.queryByTestId('workspace-folder-skeleton')).toBeNull();
    });
  });

  describe('when a folder holds thousands of files', () => {
    it('draws only the rows near the view, each with its place in the folder', async () => {
      server.use(listHandler({ '.': rootWithLogsListing, logs: logsListing }));
      renderView();

      fireEvent.click(await screen.findByRole('treeitem', { name: /^logs/ }));

      const first = await screen.findByRole('treeitem', { name: /^run-0\.json/ });
      expect(first.getAttribute('aria-level')).toBe('2');
      expect(first.getAttribute('aria-posinset')).toBe('1');
      expect(first.getAttribute('aria-setsize')).toBe(String(LOG_COUNT));
      expect(screen.getAllByRole('treeitem').length).toBeLessThan(60);
      expect(screen.queryByRole('treeitem', { name: new RegExp(`^run-${LOG_COUNT - 1}\\.json`) })).toBeNull();
    });

    it('moves one tab stop with the arrow keys, up to the parent with Left, and closes it with Left again', async () => {
      server.use(listHandler({ '.': rootWithLogsListing, logs: logsListing }));
      renderView();
      const folder = await screen.findByRole('treeitem', { name: /^logs/ });
      fireEvent.click(folder);
      await screen.findByRole('treeitem', { name: /^run-0\.json/ });
      folder.focus();

      fireEvent.keyDown(folder, { key: 'ArrowDown' });
      const first = screen.getByRole('treeitem', { name: /^run-0\.json/ });
      expect(document.activeElement).toBe(first);
      expect(first.tabIndex).toBe(0);
      expect(screen.getByRole('treeitem', { name: /^logs/ }).tabIndex).toBe(-1);

      fireEvent.keyDown(first, { key: 'ArrowLeft' });
      expect(document.activeElement).toBe(screen.getByRole('treeitem', { name: /^logs/ }));

      fireEvent.keyDown(document.activeElement ?? folder, { key: 'ArrowLeft' });
      expect(screen.getByRole('treeitem', { name: /^logs/ }).getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByRole('treeitem', { name: /^run-0\.json/ })).toBeNull();
    });
  });

  describe('when an open folder is empty', () => {
    it('keeps focus on it with Right instead of jumping to the next row', async () => {
      server.use(listHandler({ '.': rootListing, docs: { path: 'docs', entries: [] } }));
      renderView();
      const docs = await screen.findByRole('treeitem', { name: /^docs/ });
      fireEvent.click(docs);
      await waitFor(() => expect(docs.getAttribute('aria-expanded')).toBe('true'));
      docs.focus();

      fireEvent.keyDown(docs, { key: 'ArrowRight' });

      expect(document.activeElement).toBe(screen.getByRole('treeitem', { name: /^docs/ }));
    });
  });

  describe('when a folder fails to load', () => {
    it('still offers the new folder field inside it, beside the error', async () => {
      server.use(
        http.get(`${WORKSPACE_URL}/fs/list`, ({ request }) => {
          const path = new URL(request.url).searchParams.get('path');
          return path === 'src'
            ? HttpResponse.json({ error: 'boom' }, { status: 500 })
            : HttpResponse.json(rootListing);
        }),
      );
      renderView({ onCreateDirectory: vi.fn() });

      fireEvent.click(await screen.findByRole('button', { name: 'New folder in src' }));

      const error = (await screen.findByText('Could not load folder.')).closest('[role="treeitem"]');
      const field = screen.getByPlaceholderText('Folder name').closest('[role="treeitem"]');
      expect([field?.getAttribute('aria-posinset'), field?.getAttribute('aria-setsize')]).toEqual(['1', '2']);
      expect([error?.getAttribute('aria-posinset'), error?.getAttribute('aria-setsize')]).toEqual(['2', '2']);
    });
  });

  describe('when a folder is a mount', () => {
    it('labels it with the mount name', async () => {
      server.use(listHandler({ '.': mountedRootListing }));
      renderView();
      expect(await screen.findByRole('img', { name: 'Mount: Data bucket' })).toBeTruthy();
      expect(screen.queryByRole('img', { name: /Mount: .*src/ })).toBeNull();
    });
  });

  describe('when a mount is read-only', () => {
    it('shows a lock', async () => {
      server.use(listHandler({ '.': mountedRootListing }));
      renderView({ readOnlyPaths: ['data'] });
      expect(await screen.findByRole('img', { name: 'Read-only' })).toBeTruthy();
    });
  });

  describe('when a mount errored', () => {
    it('shows the error', async () => {
      server.use(listHandler({ '.': mountedRootListing }));
      renderView();
      expect(await screen.findByRole('img', { name: 'Mount error: Bucket not found' })).toBeTruthy();
    });
  });

  describe('when a skill count is provided', () => {
    it('shows it next to the files in the aside title', async () => {
      server.use(listHandler({ '.': rootListing }));

      renderView({ skillCount: 3 });

      expect(await screen.findByText('Files')).toBeTruthy();
      expect(screen.getByText('3 Skills')).toBeTruthy();
    });

    it('uses the singular for one skill', async () => {
      server.use(listHandler({ '.': rootListing }));

      renderView({ skillCount: 1 });

      expect(await screen.findByText('1 Skill')).toBeTruthy();
    });
  });

  describe('when no counts are provided', () => {
    it('shows a plain Files title', async () => {
      server.use(listHandler({ '.': rootListing }));

      renderView();

      expect(await screen.findByText('Files')).toBeTruthy();
      expect(screen.queryByText(/Skill/)).toBeNull();
    });
  });

  describe('when the active file is nested', () => {
    it('expands its parent folders and selects it', async () => {
      const paths = spyListedPaths({
        '.': rootListing,
        docs: docsListing,
        'docs/guides': guidesListing,
        src: srcListing,
      });
      server.use(readHandler());

      renderView({ initialFile: 'docs/guides/intro.md' });

      const file = await screen.findByRole('treeitem', { name: /^intro\.md/ });
      expect(file.getAttribute('aria-selected')).toBe('true');
      expect(screen.getByRole('treeitem', { name: /^docs/ }).getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByRole('treeitem', { name: /^guides/ }).getAttribute('aria-expanded')).toBe('true');
      expect([...paths].sort()).toEqual(['.', 'docs', 'docs/guides']);
    });
  });

  describe('when the active file changes to another nested file', () => {
    it('expands the new parents and keeps opened folders open', async () => {
      server.use(
        listHandler({ '.': rootListing, docs: docsListing, 'docs/guides': guidesListing, src: srcListing }),
        readHandler(),
      );
      const view = (activeFilePath?: string) => (
        <WorkspaceBrowser workspaceId={WORKSPACE_ID} activeFilePath={activeFilePath} onActiveFileChange={vi.fn()} />
      );
      const { rerender } = renderWithProviders(view());
      fireEvent.click(await screen.findByRole('treeitem', { name: /^src/ }));
      await screen.findByRole('treeitem', { name: /^index\.ts/ });

      rerender(view('docs/guides/intro.md'));

      expect(await screen.findByRole('treeitem', { name: /^intro\.md/ })).toBeTruthy();
      expect(screen.getByRole('treeitem', { name: /^src/ }).getAttribute('aria-expanded')).toBe('true');
    });
  });

  describe('when a file is clicked', () => {
    it('marks it active and renders it as highlighted code', async () => {
      server.use(listHandler({ '.': rootListing, src: srcListing }), readHandler());
      renderView();

      fireEvent.click(await screen.findByRole('treeitem', { name: /^src/ }));
      const file = await screen.findByRole('treeitem', { name: /^index\.ts/ });
      fireEvent.click(file);

      expect(file.getAttribute('aria-selected')).toBe('true');
      expect(screen.getByTestId('workspace-file-path').textContent).toBe('src/index.ts');
      await waitFor(() => expect(document.querySelector('[class^="syntax-"]')).toBeTruthy(), { timeout: 5000 });
    });
  });

  describe('when initialFile is a markdown file', () => {
    it('renders it as markdown without any click', async () => {
      server.use(listHandler({ '.': rootListing }), readHandler());

      renderView({ initialFile: 'README.md' });

      expect(screen.getByTestId('workspace-file-path').textContent).toBe('README.md');
      expect(await screen.findByRole('heading', { name: 'Hello workspace' })).toBeTruthy();
      expect((await screen.findByRole('treeitem', { name: /^README\.md/ })).getAttribute('aria-selected')).toBe('true');
    });
  });

  describe('when a markdown file shows images', () => {
    it('loads images next to it from the workspace and leaves web images as they are', async () => {
      server.use(listHandler({ '.': rootListing }), readHandler());
      renderView({ initialFile: 'docs/guides/images.md' });

      const logo = await screen.findByRole('img', { name: 'Logo' });
      await waitFor(() => expect(logo.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo='));
      expect(screen.getByRole('img', { name: 'Badge' }).getAttribute('src')).toBe('https://example.com/badge.svg');
      expect(await screen.findByText('Missing')).toBeTruthy();
    });
  });

  describe('when a markdown file starts with frontmatter', () => {
    it('shows the frontmatter as YAML above the rendered markdown', async () => {
      server.use(listHandler({ '.': rootListing }), readHandler());

      renderView({ initialFile: 'skills/review/SKILL.md' });

      const heading = await screen.findByRole('heading', { name: 'Review skill' });
      const frontmatter = await screen.findByTestId('workspace-frontmatter');
      await waitFor(() => expect(frontmatter.textContent).toContain('name: review'));
      expect(frontmatter.textContent).toContain('description: Reviews code');
      expect(frontmatter.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.queryByText(/name: review/, { selector: 'p' })).toBeNull();
    });
  });

  describe('when the active file is minified JSON', () => {
    it('shows it indented without changing a value, and Raw shows the file as stored', async () => {
      server.use(listHandler({ '.': rootListing }), readHandler());
      renderView({ initialFile: 'cache/digest.json' });

      const formatted = [
        '{',
        '  "rows": [',
        '    {',
        '      "id": 12345678901234567890,',
        '      "2": 1.0,',
        '      "1": "a,b:{c} \\"q\\""',
        '    }',
        '  ],',
        '  "empty": {},',
        '  "list": []',
        '}',
      ].join('\n');
      await waitFor(() => expect(document.querySelector('figure pre')?.textContent).toBe(formatted));
      expect(screen.getByRole('tab', { name: 'Formatted' }).getAttribute('aria-selected')).toBe('true');

      fireEvent.click(screen.getByRole('tab', { name: 'Raw' }));

      await waitFor(() =>
        expect(document.querySelector('figure pre')?.textContent).toBe(fileContents['cache/digest.json']),
      );
    });
  });

  describe('when the active file is JSON too large to color in a code block', () => {
    it('shows it colored in a read-only editor that draws only part of the file', async () => {
      server.use(listHandler({ '.': rootListing }), readHandler());
      renderView({ initialFile: 'cache/large.json' });

      const editor = await screen.findByRole('textbox', { name: 'cache/large.json' });
      expect(editor.getAttribute('contenteditable')).toBe('false');
      expect(editor.textContent).toContain('"id": "row-0",');
      expect(editor.textContent).not.toContain('"id": "row-999",');
      expect(document.querySelector('figure pre')).toBeNull();
    });
  });

  describe('when the active file is source code too large to color in a code block', () => {
    it('shows it in a read-only editor that draws only part of the file', async () => {
      server.use(listHandler({ '.': rootListing }), readHandler());
      renderView({ initialFile: 'src/large.ts' });

      const editor = await screen.findByRole('textbox', { name: 'src/large.ts' });
      expect(editor.getAttribute('contenteditable')).toBe('false');
      expect(editor.textContent).toContain('export const value0 = compute(0, "row 0");');
      expect(editor.textContent).not.toContain('value1999');
      expect(document.querySelector('figure pre')).toBeNull();
    });
  });

  describe('when a JSON file is not valid JSON', () => {
    it('shows it as stored, with no formatted view', async () => {
      server.use(listHandler({ '.': rootListing }), readHandler());
      renderView({ initialFile: 'cache/broken.json' });

      await waitFor(() => expect(document.querySelector('figure pre')?.textContent).toBe('{"rows":[1,2'));
      expect(screen.queryByRole('tab', { name: 'Formatted' })).toBeNull();
    });
  });

  describe('when a JSON file is nested too deep to indent', () => {
    it('shows it as stored instead of building an indented copy', async () => {
      server.use(listHandler({ '.': rootListing }), readHandler());
      renderView({ initialFile: 'cache/nested.json' });

      await waitFor(() =>
        expect(document.querySelector('figure pre')?.textContent).toBe(fileContents['cache/nested.json']),
      );
      expect(screen.queryByRole('tab', { name: 'Formatted' })).toBeNull();
    });
  });

  describe('when the active file is binary', () => {
    it('says it cannot be previewed instead of printing its bytes', async () => {
      server.use(listHandler({ '.': rootListing }), readHandler());
      renderView({ initialFile: 'sfx/applause.wav' });

      expect(await screen.findByText('No preview available')).toBeTruthy();
      expect(document.body.textContent).not.toContain('WAVEfmt');
    });
  });

  describe('when the active file cannot be read', () => {
    it('shows an error state in the viewer', async () => {
      server.use(listHandler({ '.': rootListing }), readHandler());

      renderView({ initialFile: 'missing.ts' });

      expect(await screen.findByText('This path no longer exists.')).toBeTruthy();
    });
  });

  describe('when a search is submitted', () => {
    it('lists merged file and skill hits, and opens the clicked one', async () => {
      server.use(
        listHandler({ '.': rootListing }),
        readHandler(),
        http.get(`${WORKSPACE_URL}/search`, () => HttpResponse.json(fileSearchResponse)),
        http.get(`${WORKSPACE_URL}/skills/search`, () => HttpResponse.json(skillSearchResponse)),
      );
      renderView();

      fireEvent.click(screen.getByRole('button', { name: 'Search files and skills' }));
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search query' }), {
        target: { value: 'hello' },
      });

      const results = await screen.findByRole('list', { name: 'Search results' });
      const hits = await within(results).findAllByRole('button');
      expect(hits.map(hit => hit.textContent)).toEqual([
        expect.stringContaining('review'),
        expect.stringContaining('README.md'),
      ]);
      expect(screen.queryByRole('tree')).toBeNull();

      fireEvent.click(hits[0]);

      expect(screen.getByTestId('workspace-file-path').textContent).toBe('skills/review/SKILL.md');
      expect(await screen.findByRole('heading', { name: 'Review skill' })).toBeTruthy();
    });
  });

  describe('when a search matches nothing', () => {
    it('shows an empty state', async () => {
      server.use(
        listHandler({ '.': rootListing }),
        http.get(`${WORKSPACE_URL}/search`, () => HttpResponse.json({ ...fileSearchResponse, results: [] })),
        http.get(`${WORKSPACE_URL}/skills/search`, () => HttpResponse.json({ ...skillSearchResponse, results: [] })),
      );
      renderView();

      fireEvent.click(screen.getByRole('button', { name: 'Search files and skills' }));
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search query' }), {
        target: { value: 'zzz' },
      });

      expect(await screen.findByText('No results')).toBeTruthy();
    });
  });

  describe('when the search is opened', () => {
    it('replaces the header actions with the search bar and a close button', async () => {
      server.use(listHandler({ '.': rootListing }));
      renderView({ onCreateDirectory: vi.fn() });
      await screen.findByRole('tree');

      fireEvent.click(screen.getByRole('button', { name: 'Search files and skills' }));

      expect(screen.getByRole('searchbox')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Search files and skills' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'New folder' })).toBeNull();
      expect(screen.queryByRole('tree')).toBeNull();
      expect(screen.getByText('Type to find matching content.')).toBeTruthy();
    });

    it('restores the tree and actions when closed', async () => {
      server.use(listHandler({ '.': rootListing }));
      renderView({ onCreateDirectory: vi.fn() });
      await screen.findByRole('tree');

      fireEvent.click(screen.getByRole('button', { name: 'Search files and skills' }));
      fireEvent.click(screen.getByRole('button', { name: 'Close search' }));

      expect(await screen.findByRole('tree')).toBeTruthy();
      expect(screen.queryByRole('searchbox')).toBeNull();
      expect(screen.getByRole('button', { name: 'New folder' })).toBeTruthy();
    });
  });

  describe('when the listing is forbidden', () => {
    it('shows a permission notice', async () => {
      server.use(http.get(`${WORKSPACE_URL}/fs/list`, () => HttpResponse.json({ error: 'no' }, { status: 403 })));
      renderView();

      expect(await screen.findByText("You don't have permission to access this.")).toBeTruthy();
    });
  });

  describe('when the root folder does not exist yet', () => {
    it('shows the workspace as empty', async () => {
      server.use(http.get(`${WORKSPACE_URL}/fs/list`, () => HttpResponse.json({ error: 'nope' }, { status: 404 })));
      renderView();

      expect(await screen.findByText('This workspace is empty')).toBeTruthy();
      expect(screen.queryByText('This path no longer exists.')).toBeNull();
      expect(screen.queryByText('Select a file')).toBeNull();
    });

    it('offers Add skill next to New folder', async () => {
      server.use(
        http.get(`${WORKSPACE_URL}/fs/list`, () => HttpResponse.json({ error: 'nope' }, { status: 404 })),
        ...skillsShHandlers,
      );
      renderView({ onCreateDirectory: vi.fn(), addSkill: { onInstall: vi.fn() } });

      expect(await screen.findByRole('button', { name: 'Add skill' })).toBeTruthy();
      expect(screen.getByRole('button', { name: /New folder/ })).toBeTruthy();
    });
  });

  describe('when addSkill is provided', () => {
    it('installs the picked skill from the dialog and closes it', async () => {
      server.use(listHandler({ '.': rootListing }), ...skillsShHandlers);
      const onInstall = vi.fn().mockResolvedValue(undefined);
      renderView({ addSkill: { onInstall } });

      fireEvent.click(await screen.findByRole('button', { name: 'Add skill' }));
      fireEvent.click(await screen.findByText('pdf'));
      fireEvent.click(await screen.findByTestId('install-skill-button'));

      await waitFor(() => expect(onInstall).toHaveBeenCalledWith({ repository: 'acme/skills', skillName: 'pdf' }));
      await waitFor(() => expect(screen.queryByTestId('install-skill-button')).toBeNull());
    });
  });

  describe('when addSkill is omitted', () => {
    it('hides the Add skill action', async () => {
      server.use(listHandler({ '.': rootListing }));
      renderView();

      expect(await screen.findByRole('treeitem', { name: /README\.md/ })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Add skill' })).toBeNull();
    });
  });

  describe('when the active file is an image', () => {
    it('requests it as base64 and renders an image preview', async () => {
      const encodings: (string | null)[] = [];
      server.use(
        listHandler({ '.': rootListing }),
        http.get(`${WORKSPACE_URL}/fs/read`, ({ request }) => {
          encodings.push(new URL(request.url).searchParams.get('encoding'));
          return HttpResponse.json(readResponse('logo.png'));
        }),
      );
      renderView({ initialFile: 'logo.png' });

      const image = await screen.findByRole('img', { name: 'logo.png' });
      expect(image.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');
      expect(encodings).toContain('base64');
    });
  });

  describe('when onCreateDirectory is provided', () => {
    it('calls it with the typed path and relists the parent folder', async () => {
      let rootRequests = 0;
      server.use(
        http.get(`${WORKSPACE_URL}/fs/list`, () => {
          rootRequests += 1;
          return HttpResponse.json(rootListing);
        }),
      );
      const onCreateDirectory = vi.fn();
      renderView({ onCreateDirectory });
      await screen.findByRole('tree');

      fireEvent.click(screen.getByRole('button', { name: 'New folder' }));
      fireEvent.change(await screen.findByRole('textbox', { name: 'Folder path' }), {
        target: { value: './guides/' },
      });
      const before = rootRequests;
      fireEvent.click(screen.getByRole('button', { name: 'Create' }));

      await waitFor(() => expect(onCreateDirectory).toHaveBeenCalledWith('guides'));
      await waitFor(() => expect(rootRequests).toBeGreaterThan(before));
    });

    it('creates a folder inside the folder the user picked and relists it', async () => {
      let srcRequests = 0;
      server.use(
        http.get(`${WORKSPACE_URL}/fs/list`, ({ request }) => {
          const path = new URL(request.url).searchParams.get('path');
          if (path === 'src') {
            srcRequests += 1;
            return HttpResponse.json(srcListing);
          }
          return HttpResponse.json(rootListing);
        }),
      );
      const onCreateDirectory = vi.fn();
      renderView({ onCreateDirectory });

      fireEvent.click(await screen.findByRole('button', { name: 'New folder in src' }));
      const input = await screen.findByPlaceholderText('Folder name');
      await screen.findByRole('treeitem', { name: /^index\.ts/ });
      const before = srcRequests;
      fireEvent.change(input, { target: { value: 'utils' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      await waitFor(() => expect(onCreateDirectory).toHaveBeenCalledWith('src/utils'));
      await waitFor(() => expect(srcRequests).toBeGreaterThan(before));
      expect(screen.queryByPlaceholderText('Folder name')).toBeNull();
    });

    it('shows the new folder in the folder the user typed a nested name in', async () => {
      let created = false;
      server.use(
        http.get(`${WORKSPACE_URL}/fs/list`, ({ request }) => {
          const path = new URL(request.url).searchParams.get('path');
          if (path !== 'src') return HttpResponse.json(rootListing);
          if (!created) return HttpResponse.json(srcListing);
          return HttpResponse.json({
            ...srcListing,
            entries: [...srcListing.entries, { name: 'utils', type: 'directory' }],
          });
        }),
      );
      const onCreateDirectory = vi.fn(() => {
        created = true;
      });
      renderView({ onCreateDirectory });

      fireEvent.click(await screen.findByRole('button', { name: 'New folder in src' }));
      const input = await screen.findByPlaceholderText('Folder name');
      await screen.findByRole('treeitem', { name: /^index\.ts/ });
      fireEvent.change(input, { target: { value: 'utils/helpers' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      expect(onCreateDirectory).toHaveBeenCalledWith('src/utils/helpers');
      // The field names its row while it is open, so wait for it to close.
      await waitFor(() => expect(screen.queryByPlaceholderText('Folder name')).toBeNull());
      // Sooner than the 10 s poll would list it.
      expect(await screen.findByRole('treeitem', { name: /^utils/ }, { timeout: 2000 })).not.toBeNull();
    });
  });

  describe('without onCreateDirectory', () => {
    it('shows no new folder action', async () => {
      server.use(listHandler({ '.': rootListing }));
      renderView();
      await screen.findByRole('tree');

      expect(screen.queryByRole('button', { name: 'New folder' })).toBeNull();
    });
  });

  describe('when onActiveFileChange is provided', () => {
    it('reports the file the user opens', async () => {
      server.use(listHandler({ '.': rootListing }), readHandler());
      const onActiveFileChange = vi.fn();
      renderView({ onActiveFileChange });

      fireEvent.click(await screen.findByRole('treeitem', { name: /^README\.md/ }));

      expect(onActiveFileChange).toHaveBeenCalledWith('README.md');
    });
  });

  describe('when a folder is read-only', () => {
    it('hides the delete action on it but keeps it elsewhere', async () => {
      server.use(listHandler({ '.': rootListing }));
      renderView({ onDelete: vi.fn(), readOnlyPaths: ['src'] });

      await screen.findByRole('treeitem', { name: /^src/ });

      expect(screen.queryByRole('button', { name: 'Delete src' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Delete README.md' })).toBeTruthy();
    });
  });

  describe('when neither files nor skills are searchable', () => {
    it('shows no search action', async () => {
      server.use(listHandler({ '.': rootListing }));
      renderView({ searchFiles: false, searchSkills: false });
      await screen.findByRole('tree');

      expect(screen.queryByRole('button', { name: 'Search files and skills' })).toBeNull();
    });
  });

  describe('when a skill search hit is clicked', () => {
    it('opens its SKILL.md in the viewer and reports it as the active file', async () => {
      server.use(
        listHandler({ '.': rootListing }),
        readHandler(),
        http.get(`${WORKSPACE_URL}/search`, () => HttpResponse.json(fileSearchResponse)),
        http.get(`${WORKSPACE_URL}/skills/search`, () => HttpResponse.json(skillSearchResponse)),
      );
      const onActiveFileChange = vi.fn();
      renderView({ onActiveFileChange });

      fireEvent.click(screen.getByRole('button', { name: 'Search files and skills' }));
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search query' }), { target: { value: 'hello' } });
      const results = await screen.findByRole('list', { name: 'Search results' });
      fireEvent.click(within(results).getByRole('button', { name: /review/ }));

      expect(onActiveFileChange).toHaveBeenCalledWith('skills/review/SKILL.md');
      expect(screen.getByTestId('workspace-file-path').textContent).toBe('skills/review/SKILL.md');
      expect(await screen.findByRole('heading', { name: 'Review skill' })).toBeTruthy();
    });
  });

  describe('when files have a size', () => {
    it('shows the formatted size on the file row', async () => {
      server.use(listHandler({ '.': rootListing }));
      renderView();

      const file = await screen.findByRole('treeitem', { name: /^README\.md/ });

      expect(within(file).getByText('20 B')).toBeTruthy();
    });
  });

  describe('when asideActions are provided', () => {
    it('renders them in the aside header', async () => {
      server.use(listHandler({ '.': rootListing }));
      renderView({ asideActions: <button type="button">New folder</button> });

      expect(await screen.findByRole('button', { name: 'New folder' })).toBeTruthy();
    });
  });

  describe('when onDelete is not provided', () => {
    it('shows no delete action', async () => {
      server.use(listHandler({ '.': rootListing }));
      renderView();

      await screen.findByRole('treeitem', { name: /^README\.md/ });

      expect(screen.queryByRole('button', { name: /^Delete / })).toBeNull();
    });
  });

  describe('when a file deletion is confirmed', () => {
    it('calls onDelete with the file, clears it from the viewer and relists its folder', async () => {
      const paths: string[] = [];
      let listing = rootListing;
      server.use(
        http.get(`${WORKSPACE_URL}/fs/list`, ({ request }) => {
          paths.push(new URL(request.url).searchParams.get('path') ?? '.');
          return HttpResponse.json(listing);
        }),
        readHandler(),
      );
      const deleted: unknown[] = [];
      renderView({
        initialFile: 'README.md',
        onDelete: async entry => {
          deleted.push(entry);
          listing = { ...rootListing, entries: rootListing.entries.filter(e => e.name !== 'README.md') };
        },
      });

      fireEvent.click(await screen.findByRole('button', { name: 'Delete README.md' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

      await waitFor(() => expect(screen.queryByRole('treeitem', { name: /^README\.md/ })).toBeNull());
      expect(deleted).toEqual([{ path: 'README.md', type: 'file' }]);
      expect(screen.queryByTestId('workspace-file-path')).toBeNull();
      expect(new Set(paths).size).toBe(1);
      expect(paths.length).toBeGreaterThan(1);
    });
  });

  describe('when a folder deletion is confirmed', () => {
    it('calls onDelete with the directory without expanding it', async () => {
      const paths = spyListedPaths({ '.': rootListing });
      const deleted: unknown[] = [];
      renderView({ onDelete: entry => void deleted.push(entry) });

      fireEvent.click(await screen.findByRole('button', { name: 'Delete src' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

      await waitFor(() => expect(deleted).toEqual([{ path: 'src', type: 'directory' }]));
      expect(screen.getByRole('treeitem', { name: /^src/ }).getAttribute('aria-expanded')).toBe('false');
      expect([...paths]).toEqual(['.']);
    });

    it('closes an open folder it deleted, so its listing is not requested again', async () => {
      const requests: string[] = [];
      server.use(
        http.get(`${WORKSPACE_URL}/fs/list`, ({ request }) => {
          const path = new URL(request.url).searchParams.get('path') ?? '.';
          requests.push(path);
          return HttpResponse.json(path === 'src' ? srcListing : rootListing);
        }),
      );
      renderView({ onDelete: () => {} });
      const src = await screen.findByRole('treeitem', { name: /^src/ });
      fireEvent.click(src);
      await screen.findByRole('treeitem', { name: /^index\.ts/ });

      fireEvent.click(screen.getByRole('button', { name: 'Delete src' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

      await waitFor(() =>
        expect(screen.getByRole('treeitem', { name: /^src/ }).getAttribute('aria-expanded')).toBe('false'),
      );
      const before = requests.filter(path => path === 'src').length;
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(requests.filter(path => path === 'src').length).toBe(before);
      expect(screen.queryByRole('treeitem', { name: /^index\.ts/ })).toBeNull();
    });
  });

  describe('when a folder holding the open file is deleted', () => {
    it('clears the file from the viewer', async () => {
      server.use(listHandler({ '.': rootListing, src: srcListing }), readHandler());
      renderView({ initialFile: 'src/index.ts', onDelete: () => {} });
      await screen.findByRole('treeitem', { name: /^index\.ts/ });

      fireEvent.click(screen.getByRole('button', { name: 'Delete src' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

      await waitFor(() => expect(screen.queryByTestId('workspace-file-path')).toBeNull());
      expect(screen.getByText('Select a file')).toBeTruthy();
    });
  });

  describe('when a deletion fails', () => {
    it('keeps the dialog open so the user can retry or cancel', async () => {
      server.use(listHandler({ '.': rootListing }), readHandler());
      const onDelete = vi.fn<NonNullable<ViewProps['onDelete']>>().mockRejectedValue(new Error('locked'));
      renderView({ initialFile: 'README.md', onDelete });

      fireEvent.click(await screen.findByRole('button', { name: 'Delete README.md' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

      await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Delete' }).getAttribute('aria-disabled')).toBeNull(),
      );
      expect(screen.getByRole('alertdialog')).toBeTruthy();
      expect(screen.getByTestId('workspace-file-path').textContent).toBe('README.md');
    });
  });

  describe('when creating a folder fails', () => {
    it('keeps the dialog open with the typed path', async () => {
      server.use(listHandler({ '.': rootListing }));
      const onCreateDirectory = vi
        .fn<NonNullable<ViewProps['onCreateDirectory']>>()
        .mockRejectedValue(new Error('exists'));
      renderView({ onCreateDirectory });
      await screen.findByRole('tree');

      fireEvent.click(screen.getByRole('button', { name: 'New folder' }));
      fireEvent.change(await screen.findByRole('textbox', { name: 'Folder path' }), { target: { value: 'guides' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create' }));

      await waitFor(() => expect(onCreateDirectory).toHaveBeenCalledWith('guides'));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Create' }).getAttribute('aria-disabled')).toBeNull(),
      );
      expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Folder path' }).value).toBe('guides');
    });

    it('keeps the inline field open', async () => {
      server.use(listHandler({ '.': rootListing, src: srcListing }));
      const onCreateDirectory = vi
        .fn<NonNullable<ViewProps['onCreateDirectory']>>()
        .mockRejectedValue(new Error('exists'));
      renderView({ onCreateDirectory });

      fireEvent.click(await screen.findByRole('button', { name: 'New folder in src' }));
      const input = await screen.findByPlaceholderText('Folder name');
      fireEvent.change(input, { target: { value: 'utils' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      await waitFor(() => expect(onCreateDirectory).toHaveBeenCalledWith('src/utils'));
      expect(screen.getByPlaceholderText('Folder name')).toBe(input);
    });
  });

  describe('when a deletion is cancelled', () => {
    it('does not call onDelete', async () => {
      server.use(listHandler({ '.': rootListing }));
      const deleted: unknown[] = [];
      renderView({ onDelete: entry => void deleted.push(entry) });

      fireEvent.click(await screen.findByRole('button', { name: 'Delete README.md' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(deleted).toEqual([]);
    });
  });
});
