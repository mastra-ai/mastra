import type { WorkspaceChange } from '@mastra/client-js';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';

import type { WorkspaceChangesSummary } from './changes-overview';
import { WorkspaceBranchSkeleton, WorkspaceSection, WorkspaceSectionSkeleton } from './workspace-section';
import { Button } from '@/ds/components/Button';
import { TooltipProvider } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt';

const files: WorkspaceChange[] = [
  { path: 'src/ledger/export.ts', status: 'added', additions: 84, deletions: 0 },
  { path: 'src/ledger/ledger-page.tsx', status: 'modified', additions: 22, deletions: 9 },
  { path: 'src/ledger/copy-table.ts', status: 'deleted', additions: 0, deletions: 41 },
  { path: 'tests/ledger/export.test.ts', status: 'added', additions: 63, deletions: 0 },
];

const read = (
  changes: WorkspaceChange[],
  repositories?: { total: number; changed: number; unreadable: number },
): WorkspaceChangesSummary => ({
  state: 'read',
  stats: {
    files: changes,
    additions: changes.reduce((sum, change) => sum + (change.additions ?? 0), 0),
    deletions: changes.reduce((sum, change) => sum + (change.deletions ?? 0), 0),
    repositories,
  },
});

/** More files than the card draws tiles for. */
const manyFiles: WorkspaceChange[] = Array.from({ length: 64 }, (_, index) => ({
  path: `src/ledger/columns/column-${index + 1}.ts`,
  status: 'modified',
  additions: (index * 7) % 40,
  deletions: (index * 11) % 30,
}));

const meta = {
  title: 'Factory/Session/Workspace Section',
  component: WorkspaceSection,
  args: {
    workspace: {
      branch: 'dana/ledger-csv-export-with-quoted-values',
      baseBranch: 'main',
      repository: 'acme/ledger',
    },
    changes: read(files),
    onOpen: fn(),
  },
  decorators: [
    Story => (
      <TooltipProvider>
        <div className="flex w-84 flex-col">
          <Story />
        </div>
      </TooltipProvider>
    ),
  ],
  argTypes: {
    workspace: { description: "The session's branch; without it the section says it is unavailable." },
    branchPlaceholder: { control: false },
    action: { control: false },
  },
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          "A session's branch and what changed on it, as a card of the session's side panel. The card opens the diff, and the branch icon copies the branch's name.",
      },
    },
  },
} satisfies Meta<typeof WorkspaceSection>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A tile per file, split between the lines it adds and removes. Pointing at one names the file. */
export const FewFiles: Story = {
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Changes, 4 files' }));
    await expect(args.onOpen).toHaveBeenCalledOnce();
    await expect(canvas.getByRole('button', { name: /^Copy branch/ })).toBeVisible();
  },
};

/** Past four files, the rest are counted. */
export const ManyFiles: Story = {
  args: { changes: read(manyFiles) },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('+60')).toBeVisible();
  },
};

/** Conflicts come first, outlined, since they block the branch. */
export const Conflicts: Story = {
  args: { changes: read([...files, { path: 'package.json', status: 'conflicted' }]) },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('button', { name: 'Changes, 5 files, 1 conflict' })).toBeVisible();
  },
};

/** A workspace of several repositories, one of which couldn't be read. */
export const SeveralRepositories: Story = {
  args: { changes: read(files, { total: 4, changed: 2, unreadable: 1 }) },
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByRole('button', { name: 'Changes, 4 files in 2 of 4 repos, 1 repo unreadable' }),
    ).toBeVisible();
  },
};

export const NoChanges: Story = { args: { changes: read([]) } };

/** Reading the changes would wake the session's sandbox, so it waits until the person asks. */
export const NotRead: Story = {
  args: { changes: { state: 'unread' } },
  play: async ({ args, canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Show changes' }));
    await expect(args.onOpen).toHaveBeenCalledOnce();
  },
};

export const ReadingChanges: Story = { args: { changes: { state: 'loading' } } };

/** Git couldn't read the checkout, but its files can still be opened. */
export const FilesOnly: Story = { args: { changes: { state: 'files-only' } } };

/** Nothing can be read, so the card opens nothing: it says why, with what the host can do about it. */
export const Unreachable: Story = {
  args: {
    changes: {
      state: 'unreachable',
      notice: (
        <span className="flex flex-wrap items-center gap-2">
          <Txt as="span" variant="caption" tone="muted">
            The sandbox isn&apos;t running.
          </Txt>
          <Button size="sm">Wake sandbox</Button>
        </span>
      ),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('button', { name: 'Wake sandbox' })).toBeVisible();
    await expect(canvas.queryByRole('button', { name: /changes/i })).not.toBeInTheDocument();
  },
};

/** The session itself is still loading, so its branch isn't known yet. */
export const BranchLoading: Story = {
  args: { workspace: undefined, branchPlaceholder: <WorkspaceBranchSkeleton />, changes: { state: 'loading' } },
};

export const BranchUnavailable: Story = {
  args: { workspace: undefined, changes: { state: 'files-only' } },
};

/** Stands in while the host reads the card, before it knows the workspace. */
export const Loading: Story = { render: () => <WorkspaceSectionSkeleton /> };
