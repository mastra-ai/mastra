// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import type { WorkspaceFsListResponse } from '@mastra/client-js';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { useWorkspaceContext } from '../use-workspace-context';
import type { WorkspaceDeleteHandler, WorkspaceTreeCreateDirectoryHandler } from '../use-workspace-context';
import { Workspace } from '../workspace';
import type { WorkspaceFolderListing } from '../workspace-tree-rows';
import { recordRequests } from '@/test/record-requests';

type Entries = WorkspaceFsListResponse['entries'];

const root: Entries = [
  { name: 'src', type: 'directory' },
  { name: 'README.md', type: 'file', size: 20 },
];
const src: Entries = [
  { name: 'index.ts', type: 'file', size: 18 },
  { name: 'util.ts', type: 'file', size: 12 },
];

interface TreeProps {
  /** What the host has of each folder, by path. A folder missing here is still loading. */
  folders?: Record<string, WorkspaceFolderListing>;
  initialFile?: string;
  /** A file a link outside the tree opens, as the browser's back and forward buttons do. */
  linkTo?: string;
  readOnlyPaths?: string[];
  onDelete?: WorkspaceDeleteHandler;
  onCreateDirectory?: WorkspaceTreeCreateDirectoryHandler;
}

/** Hands the tree the listings of the folders it shows, as a host does once it loaded them. */
function HostedTree({ folders = {}, ...handlers }: Pick<TreeProps, 'folders' | 'onDelete' | 'onCreateDirectory'>) {
  const { expandedFolders } = useWorkspaceContext();
  const listings = new Map<string, WorkspaceFolderListing>();
  for (const path of expandedFolders) listings.set(path, folders[path] ?? { status: 'pending' });
  return <Workspace.Tree root={root} listings={listings} {...handlers} />;
}

function Tree({ initialFile, linkTo, readOnlyPaths, ...props }: TreeProps) {
  const [activeFilePath, setActiveFilePath] = useState(initialFile);
  return (
    <>
      {linkTo ? <button onClick={() => setActiveFilePath(linkTo)}>Follow link</button> : null}
      <Workspace.Root
        activeFilePath={activeFilePath}
        onActiveFileChange={setActiveFilePath}
        readOnlyPaths={readOnlyPaths}
      >
        <HostedTree {...props} />
        <Workspace.FilePath />
      </Workspace.Root>
    </>
  );
}

const treeitem = (name: string) => screen.getByRole('treeitem', { name: new RegExp(`^${name.replace('.', '\\.')}`) });

describe('Workspace.Tree', () => {
  describe('when the host has the top-level entries', () => {
    it('lists them closed, without a request of its own', () => {
      const requests = recordRequests();
      render(<Tree />);

      expect(treeitem('src').getAttribute('aria-expanded')).toBe('false');
      expect(within(treeitem('README.md')).getByText('20 B')).toBeTruthy();
      expect(requests).toEqual([]);
    });
  });

  describe('when a folder is opened', () => {
    it('spins next to it until the host has its listing', () => {
      render(<Tree />);

      fireEvent.click(treeitem('src'));

      expect(within(treeitem('src')).getByRole('status', { name: 'Loading src' })).toBeTruthy();
    });

    it('shows its entries once the host has them', () => {
      render(<Tree folders={{ src: { status: 'loaded', entries: src } }} />);

      fireEvent.click(treeitem('src'));

      expect(treeitem('src').getAttribute('aria-expanded')).toBe('true');
      expect(treeitem('index.ts').getAttribute('aria-level')).toBe('2');
    });

    it('says when the host could not list it', () => {
      render(<Tree folders={{ src: { status: 'error', error: new Error('boom') } }} />);

      fireEvent.click(treeitem('src'));

      expect(screen.getByText('Could not load folder.')).toBeTruthy();
    });
  });

  describe('when the open file is nested', () => {
    it('opens its folders and selects it', () => {
      render(<Tree initialFile="src/index.ts" folders={{ src: { status: 'loaded', entries: src } }} />);

      expect(treeitem('src').getAttribute('aria-expanded')).toBe('true');
      expect(treeitem('index.ts').getAttribute('aria-selected')).toBe('true');
    });
  });

  describe('when a link outside the tree opens a file', () => {
    const folders: Record<string, WorkspaceFolderListing> = { src: { status: 'loaded', entries: src } };

    it('opens its folders, even one the user closed', () => {
      render(<Tree initialFile="src/index.ts" linkTo="src/util.ts" folders={folders} />);
      fireEvent.click(treeitem('src'));
      expect(treeitem('src').getAttribute('aria-expanded')).toBe('false');

      fireEvent.click(screen.getByRole('button', { name: 'Follow link' }));

      expect(treeitem('src').getAttribute('aria-expanded')).toBe('true');
      expect(treeitem('util.ts').getAttribute('aria-selected')).toBe('true');
    });

    it('keeps its folders open once another file is clicked', () => {
      render(<Tree linkTo="src/index.ts" folders={folders} />);
      fireEvent.click(screen.getByRole('button', { name: 'Follow link' }));

      fireEvent.click(treeitem('README.md'));

      expect(screen.getByTestId('workspace-file-path').textContent).toBe('README.md');
      expect(treeitem('src').getAttribute('aria-expanded')).toBe('true');
    });
  });

  describe('when a file is clicked', () => {
    it('makes it the open file', () => {
      render(<Tree />);

      fireEvent.click(treeitem('README.md'));

      expect(screen.getByTestId('workspace-file-path').textContent).toBe('README.md');
    });
  });

  describe('without a delete handler', () => {
    it('offers no delete action', () => {
      render(<Tree />);

      expect(screen.queryByRole('button', { name: /^Delete / })).toBeNull();
    });
  });

  describe('when a deletion is confirmed', () => {
    it('waits for the host, then forgets the entry and closes the dialog', async () => {
      let finish: () => void = () => {};
      const onDelete = vi.fn<WorkspaceDeleteHandler>(
        () =>
          new Promise<void>(resolve => {
            finish = resolve;
          }),
      );
      render(<Tree initialFile="README.md" onDelete={onDelete} />);

      fireEvent.click(screen.getByRole('button', { name: 'Delete README.md' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

      expect(onDelete).toHaveBeenCalledWith({ path: 'README.md', type: 'file' });
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Delete' }).getAttribute('aria-disabled')).toBe('true'),
      );

      finish();

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    });
  });

  describe('when a folder is read-only', () => {
    it('offers neither delete nor new folder inside it', () => {
      render(<Tree readOnlyPaths={['src']} onDelete={vi.fn()} onCreateDirectory={vi.fn()} />);

      expect(screen.queryByRole('button', { name: 'Delete src' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'New folder in src' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Delete README.md' })).toBeTruthy();
    });
  });

  describe('when the user names a new folder inline', () => {
    it('hands the host its path and the folder it was typed in, and closes the field once it resolves', async () => {
      const onCreateDirectory = vi.fn<WorkspaceTreeCreateDirectoryHandler>().mockResolvedValue(undefined);
      render(<Tree folders={{ src: { status: 'loaded', entries: src } }} onCreateDirectory={onCreateDirectory} />);

      fireEvent.click(screen.getByRole('button', { name: 'New folder in src' }));
      const input = screen.getByPlaceholderText('Folder name');
      fireEvent.change(input, { target: { value: ' utils/helpers/ ' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      expect(onCreateDirectory).toHaveBeenCalledWith('src/utils/helpers', 'src');
      await waitFor(() => expect(screen.queryByPlaceholderText('Folder name')).toBeNull());
    });

    it('closes the field without a call when the name is empty', () => {
      const onCreateDirectory = vi.fn<WorkspaceTreeCreateDirectoryHandler>();
      render(<Tree folders={{ src: { status: 'loaded', entries: src } }} onCreateDirectory={onCreateDirectory} />);

      fireEvent.click(screen.getByRole('button', { name: 'New folder in src' }));
      fireEvent.keyDown(screen.getByPlaceholderText('Folder name'), { key: 'Enter' });

      expect(onCreateDirectory).not.toHaveBeenCalled();
      expect(screen.queryByPlaceholderText('Folder name')).toBeNull();
    });
  });
});

describe('Workspace.TreeSkeleton', () => {
  it('marks the tree busy', () => {
    render(<Workspace.TreeSkeleton />);

    expect(screen.getByTestId('workspace-tree-skeleton').getAttribute('aria-busy')).toBe('true');
  });
});

describe('Workspace.TreeError', () => {
  it('says the files could not be loaded', () => {
    render(<Workspace.TreeError error={new Error('boom')} />);

    expect(screen.getByText('Could not load files.')).toBeTruthy();
  });
});
