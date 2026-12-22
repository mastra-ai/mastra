import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { StudioToolCall, toolCallSpies } from '../../../../../.storybook/fixtures/chat/tool-call';
import { FileTreeBadge } from './file-tree-badge';

const actions = toolCallSpies();
const toolCallId = 'call-tree';

const tree = `src
├── mastra
│   ├── agents
│   │   └── support.ts
│   ├── tools
│   │   ├── refund.ts
│   │   └── refund.test.ts
│   └── index.ts
└── server.ts

3 directories, 5 files`;

const meta = {
  title: 'AI/Tools/Badges/File Tree Badge',
  component: FileTreeBadge,
  args: {
    toolName: 'mastra_workspace_list_files',
    toolCallId,
    args: { path: 'src', maxDepth: 3, exclude: 'node_modules' },
    result: tree,
    toolApprovalMetadata: undefined,
    isNetwork: false,
    metadata: { mode: 'stream' },
  },
  decorators: [
    Story => (
      <StudioToolCall actions={actions}>
        <Story />
      </StudioToolCall>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'Studio’s row for a workspace file listing (`ToolCard`’s `file_tree` kind): the listing options beside the path, the tree and its summary in the body.',
      },
    },
  },
} satisfies Meta<typeof FileTreeBadge>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Listed: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { expanded: false }));
    await expect(canvasElement).toHaveTextContent('refund.test.ts');
    await expect(canvasElement).toHaveTextContent('3 directories, 5 files');
  },
};

export const Listing: Story = {
  args: { result: undefined, status: 'running' },
};

export const AwaitingApproval: Story = {
  args: {
    result: undefined,
    toolApprovalMetadata: { toolCallId, toolName: 'mastra_workspace_list_files', args: {}, runId: 'run-1' },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByTestId('tool-args')).toHaveTextContent('"maxDepth": 3');
    await userEvent.click(canvas.getByRole('button', { name: 'Decline mastra_workspace_list_files' }));
    await expect(actions.declineToolcall).toHaveBeenCalledWith(toolCallId);
  },
};
