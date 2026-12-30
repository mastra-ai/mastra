// @vitest-environment jsdom
import type { WorkspaceSearchHit } from '@mastra/react/hooks/workspace';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { useWorkspaceContext } from '../use-workspace-context';
import type { WorkspaceCreateDirectoryHandler } from '../use-workspace-context';
import { Workspace } from '../workspace';
import { TooltipProvider } from '@/ds/components/Tooltip';
import { recordRequests } from '@/test/record-requests';

const hits: WorkspaceSearchHit[] = [
  { kind: 'skill', path: 'skills/review/SKILL.md', label: 'review', score: 0.9 },
  { kind: 'file', path: 'README.md', label: 'README.md', score: 0.4 },
];

/** Shows what the host's search results slot is asked for. */
function SearchedFor() {
  const { query } = useWorkspaceContext();
  return <p>Results for {query}</p>;
}

function Aside({
  children,
  onActiveFileChange = vi.fn(),
  readOnlyPaths,
}: {
  children?: ReactNode;
  onActiveFileChange?: (path: string | undefined) => void;
  readOnlyPaths?: string[];
}) {
  return (
    <TooltipProvider>
      <Workspace.Root onActiveFileChange={onActiveFileChange} readOnlyPaths={readOnlyPaths}>
        <Workspace.AsideHeader actions={<Workspace.SearchToggle />}>
          <Workspace.Search>
            <Workspace.AsideTitle skillCount={2} />
          </Workspace.Search>
        </Workspace.AsideHeader>
        <Workspace.AsideBody searchResults={<SearchedFor />}>
          <p>The tree</p>
        </Workspace.AsideBody>
        {children}
      </Workspace.Root>
    </TooltipProvider>
  );
}

describe('Workspace.AsideTitle', () => {
  it('counts the files and skills it is given', () => {
    render(<Workspace.AsideTitle fileCount={12} skillCount={3} />);

    expect(screen.getByText('12 Files')).toBeTruthy();
    expect(screen.getByText('3 Skills')).toBeTruthy();
  });

  it('uses the singular for one of each', () => {
    render(<Workspace.AsideTitle fileCount={1} skillCount={1} />);

    expect(screen.getByText('1 File')).toBeTruthy();
    expect(screen.getByText('1 Skill')).toBeTruthy();
  });

  it('says Files without a count, and leaves skills out', () => {
    render(<Workspace.AsideTitle />);

    expect(screen.getByText('Files')).toBeTruthy();
    expect(screen.queryByText(/Skill/)).toBeNull();
  });
});

describe('Workspace search', () => {
  describe('when the search opens', () => {
    it('swaps the title and the tree for the field and a prompt, without a request of its own', () => {
      const requests = recordRequests();
      render(<Aside />);

      fireEvent.click(screen.getByRole('button', { name: 'Search files and skills' }));

      expect(screen.getByRole('searchbox', { name: 'Search query' })).toBeTruthy();
      expect(screen.queryByText('2 Skills')).toBeNull();
      expect(screen.queryByText('The tree')).toBeNull();
      expect(screen.getByText('Type to find matching content.')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Search files and skills' })).toBeNull();
      expect(requests).toEqual([]);
    });
  });

  describe('when the user types', () => {
    it('hands the query to the results slot', async () => {
      render(<Aside />);
      fireEvent.click(screen.getByRole('button', { name: 'Search files and skills' }));

      fireEvent.change(screen.getByRole('searchbox', { name: 'Search query' }), { target: { value: 'hello' } });

      expect(await screen.findByText('Results for hello')).toBeTruthy();
    });
  });

  describe('when the search closes', () => {
    it('brings back the tree and drops the query', async () => {
      render(<Aside />);
      fireEvent.click(screen.getByRole('button', { name: 'Search files and skills' }));
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search query' }), { target: { value: 'hello' } });
      await screen.findByText('Results for hello');

      fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Search query' }), { key: 'Escape' });

      expect(screen.getByText('The tree')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Search files and skills' }));
      expect(screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search query' }).value).toBe('');
      expect(screen.getByText('Type to find matching content.')).toBeTruthy();
    });
  });
});

describe('Workspace.SearchResults', () => {
  it('lists the hits it is given and opens the clicked one', () => {
    const onActiveFileChange = vi.fn();
    render(
      <Aside onActiveFileChange={onActiveFileChange}>
        <Workspace.SearchResults hits={hits} />
      </Aside>,
    );

    const results = screen.getByRole('list', { name: 'Search results' });
    fireEvent.click(within(results).getByRole('button', { name: /review/ }));

    expect(
      within(results)
        .getAllByRole('button')
        .map(hit => hit.textContent),
    ).toEqual(['review', 'README.md']);
    expect(onActiveFileChange).toHaveBeenCalledWith('skills/review/SKILL.md');
  });
});

describe('Workspace search states', () => {
  it('says when nothing matched', () => {
    render(<Workspace.SearchEmpty />);

    expect(screen.getByText('No results')).toBeTruthy();
  });

  it('says why the search failed', () => {
    render(<Workspace.SearchError error={new Error('boom')} />);

    expect(screen.getByText('Search failed.')).toBeTruthy();
  });

  it('marks the results busy while they load', () => {
    const { container } = render(<Workspace.SearchResultsSkeleton />);

    expect(container.querySelector('[aria-busy="true"]')).toBeTruthy();
  });
});

describe('Workspace.Empty', () => {
  it('says the workspace is empty and offers the actions it is given', () => {
    render(<Workspace.Empty actions={<button type="button">New folder</button>} />);

    expect(screen.getByText('This workspace is empty')).toBeTruthy();
    expect(screen.getByText('Files written by your agents will show up here.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New folder' })).toBeTruthy();
  });
});

describe('Workspace.CreateDirectory', () => {
  it('hands the typed path to the host and closes once it resolves', async () => {
    const onCreateDirectory = vi.fn<WorkspaceCreateDirectoryHandler>().mockResolvedValue(undefined);
    render(
      <Aside>
        <Workspace.CreateDirectory labeled onCreateDirectory={onCreateDirectory} />
      </Aside>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'New folder' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Folder path' }), { target: { value: './docs/guides/' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(onCreateDirectory).toHaveBeenCalledWith('docs/guides');
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Folder path' })).toBeNull());
  });

  it('is not offered when the whole workspace is read-only', () => {
    render(
      <Aside readOnlyPaths={['.']}>
        <Workspace.CreateDirectory labeled onCreateDirectory={vi.fn()} />
      </Aside>,
    );

    expect(screen.queryByRole('button', { name: 'New folder' })).toBeNull();
  });
});
