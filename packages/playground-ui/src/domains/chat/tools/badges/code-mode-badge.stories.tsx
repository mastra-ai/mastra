import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { StudioToolCall, toolCallSpies } from '../../../../../.storybook/fixtures/chat/tool-call';
import { CodeModeBadge } from './code-mode-badge';

const actions = toolCallSpies();
const toolCallId = 'call-program';

const program = `const orders = await tools["shop.list_orders"]({ status: "refund_requested", limit: 20 });
const large = orders.filter(order => order.total > 50000);
console.log(\`\${large.length} large refunds\`);
return large.map(order => order.id);`;

const meta = {
  title: 'AI/Tools/Badges/Code Mode Badge',
  component: CodeModeBadge,
  args: {
    toolName: 'execute_typescript',
    toolCallId,
    code: program,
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
          'Studio’s row for a Code Mode program (`ToolCard`’s `code_mode` kind): the program, the tool calls it made as they run, then its result and console output, or the error it threw.',
      },
    },
  },
} satisfies Meta<typeof CodeModeBadge>;

export default meta;
type Story = StoryObj<typeof meta>;

/** While the program runs, its nested calls arrive as progress events. */
export const Running: Story = {
  args: {
    status: 'running',
    progress: [
      {
        type: 'data-code-mode-call',
        data: { key: 'k1', tool: 'shop.list_orders', status: 'running', startedAt: Date.now() - 1200 },
        transient: true,
      },
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { expanded: false }));
    await expect(canvas.getByTestId('code-mode-call')).toHaveAttribute('data-call-status', 'running');
    await expect(canvas.getByTestId('code-mode-call')).toHaveTextContent('shop.list_orders');
  },
};

export const Completed: Story = {
  args: {
    result: {
      success: true,
      result: ['ord_8812', 'ord_9120'],
      logs: ['2 large refunds'],
      toolCalls: [
        {
          key: 'k1',
          tool: 'shop.list_orders',
          status: 'success',
          input: { status: 'refund_requested', limit: 20 },
          durationMs: 340,
        },
      ],
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /execute_typescript|Execute typescript/i }));
    await expect(canvas.getByTestId('code-mode-program')).toHaveTextContent('shop.list_orders');
    await expect(canvas.getByTestId('code-mode-result')).toHaveTextContent('ord_9120');
    await expect(canvas.getByTestId('code-mode-logs')).toHaveTextContent('2 large refunds');
    await expect(canvas.getByText('1 call')).toBeVisible();
  },
};

export const Threw: Story = {
  args: {
    status: 'error',
    result: { success: false, error: { message: 'orders.filter is not a function', name: 'TypeError', line: 2 } },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /execute_typescript|Execute typescript/i }));
    const error = canvas.getByTestId('code-mode-error');
    await expect(error).toHaveTextContent('TypeError: orders.filter is not a function');
    await expect(error).toHaveTextContent('line 2');
    await expect(canvas.queryByTestId('code-mode-result')).not.toBeInTheDocument();
  },
};

/** A nested call that needs approval parks the program; the row opens with the decision. */
export const NestedCallAwaitsApproval: Story = {
  args: {
    progress: [
      {
        type: 'data-code-mode-call',
        data: { key: 'k1', tool: 'shop.issue_refund', status: 'suspended', durationMs: 3 },
        transient: true,
      },
    ],
    toolApprovalMetadata: { toolCallId, toolName: 'shop.issue_refund', args: { orderId: 'ord_8812' } },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByTestId('code-mode-call')).toHaveAttribute('data-call-status', 'suspended');
    await userEvent.click(canvas.getByRole('button', { name: /Approve/ }));
    await expect(actions.approveToolcall).toHaveBeenCalledWith(toolCallId);
  },
};
