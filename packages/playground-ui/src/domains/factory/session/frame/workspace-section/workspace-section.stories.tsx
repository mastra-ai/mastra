import type { WorkspaceChange } from '@mastra/client-js';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';

import { ChangeRequestBadge } from '../../../card-panel/change-request-badge';
import type { WorkspaceChangesSummary } from './workspace-changes-card';
import { WorkspaceBranchSkeleton, WorkspaceSection, WorkspaceSectionSkeleton } from './workspace-section';
import { TooltipProvider } from '@/ds/components/Tooltip';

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

/** Enough files that each becomes a tile, and some don't fit. */
const manyFiles: WorkspaceChange[] = Array.from({ length: 64 }, (_, index) => ({
  path: `src/ledger/columns/column-${index + 1}.ts`,
  status: 'modified',
  additions: (index * 7) % 40,
  deletions: (index * 11) % 30,
}));

const openRequest = {
  badge: (
    <ChangeRequestBadge
      sessionRepository="acme/ledger"
      request={{ url: 'https://github.com/acme/ledger/pull/128', provider: 'github', number: 128, status: 'open' }}
    />
  ),
  status: 'open' as const,
};

const meta = {
  title: 'Factory/Session/Workspace Section',
  component: WorkspaceSection,
  args: {
    workspace: {
      branch: 'dana/ledger-csv-export-with-quoted-values',
      baseBranch: 'main',
      repository: 'acme/ledger',
      provider: 'github',
    },
    changes: read(files),
    onOpen: fn(),
  },
  decorators: [
    Story => (
      <TooltipProvider>
        <div className="w-84 rounded-lg border border-border bg-surface-panel">
          <Story />
        </div>
      </TooltipProvider>
    ),
  ],
  argTypes: {
    workspace: { description: "The session's branch; without it the section says it is unavailable." },
    changeRequest: { control: false },
    branchPlaceholder: { control: false },
    action: { control: false },
  },
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          "A session's branch and what changed on it, in the session's side panel. The changes card opens the diff.",
      },
    },
  },
} satisfies Meta<typeof WorkspaceSection>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Up to six files are listed by name. */
export const FewFiles: Story = {
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Changes, 4 files' }));
    await expect(args.onOpen).toHaveBeenCalledOnce();
  },
};

/** Past six files each one is a tile: green mostly adds, red mostly removes, and the stronger the color the more lines changed. */
export const ManyFiles: Story = {
  args: { changes: read(manyFiles) },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText(/^\+\d+ more$/)).toBeVisible();
  },
};

/** Conflicts come first, since they block the branch. */
export const Conflicts: Story = {
  args: { changes: read([...files, { path: 'package.json', status: 'conflicted' }]) },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('button', { name: 'Changes, 5 files, 1 conflict' })).toBeVisible();
  },
};

/** The branch's pull request sits on the line to its base. */
export const WithPullRequest: Story = {
  args: { changeRequest: openRequest },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('link', { name: /#128/ })).toBeVisible();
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

export const ChangesUnavailable: Story = { args: { changes: { state: 'failed' } } };

/** The session itself is still loading, so its branch isn't known yet. */
export const BranchLoading: Story = {
  args: { workspace: undefined, branchPlaceholder: <WorkspaceBranchSkeleton />, changes: { state: 'loading' } },
};

export const BranchUnavailable: Story = {
  args: { workspace: undefined, changes: { state: 'failed' } },
};

/** Stands in while the host reads the card, before it knows the workspace. */
export const Loading: Story = { render: () => <WorkspaceSectionSkeleton /> };
