import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import type { ToolCall } from '../../services/transcript';
import { ToolCard } from './ToolCard';
import { TooltipProvider } from '@/ds/components/Tooltip';

const tool = (call: Pick<ToolCall, 'toolName'> & Partial<ToolCall>): ToolCall => ({
  toolCallId: `call-${call.toolName}`,
  argsText: '',
  status: 'done',
  output: '',
  ...call,
});

const meta = {
  title: 'AI/Transcript/Tool Card',
  component: ToolCard,
  args: {
    tool: tool({
      toolName: 'execute_command',
      args: { command: 'pnpm test csv' },
      output: 'Test Files  1 passed (1)\n     Tests  4 passed (4)',
      exit: { exitCode: 0 },
    }),
  },
  decorators: [
    Story => (
      <TooltipProvider>
        <div className="w-full max-w-3xl p-4">
          <Story />
        </div>
      </TooltipProvider>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          "One tool call in a session's transcript. The row names what the call does; it opens onto what it ran and got back, when there is something to read. Studio's chat has its own cards, under AI/Tools/Badges.",
      },
    },
  },
} satisfies Meta<typeof ToolCard>;

export default meta;
type Story = StoryObj<typeof meta>;

const open = async (canvasElement: HTMLElement) => {
  const canvas = within(canvasElement);
  await userEvent.click(canvas.getByRole('button', { expanded: false }));
  await expect(canvas.getByRole('button', { expanded: true })).toBeVisible();
  return canvas;
};

export const Command: Story = {
  play: async ({ canvasElement }) => {
    const canvas = await open(canvasElement);
    await waitFor(() => expect(canvas.getByText(/4 passed/)).toBeVisible());
  },
};

/** Output shows as it streams in. */
export const Running: Story = {
  args: {
    tool: tool({
      toolName: 'execute_command',
      args: { command: 'pnpm test csv' },
      status: 'running',
      output: 'RUN  v4.1.0 /workspace/ledger',
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = await open(canvasElement);
    await expect(canvas.getByRole('group', { name: 'Tool: execute_command' })).toHaveAttribute('aria-busy', 'true');
  },
};

export const Failed: Story = {
  args: {
    tool: tool({
      toolName: 'execute_command',
      args: { command: 'pnpm test csv' },
      status: 'error',
      output: 'AssertionError: expected 3 rows, got 4',
      exit: { exitCode: 1 },
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = await open(canvasElement);
    await waitFor(() => expect(canvas.getByText(/expected 3 rows/)).toBeVisible());
  },
};

const page = { id: 'page-refunds', name: 'Refund policy' };

/** A Knowledge call says what it did, and lists the pages it found. */
export const KnowledgeSearch: Story = {
  args: {
    tool: tool({
      toolName: 'knowledge_search',
      args: { query: 'refunds over $500' },
      result: { results: [{ page, note: { id: 'note-1', text: 'Refunds over $500 need a manager’s approval.' } }] },
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = await open(canvasElement);
    await waitFor(() => expect(canvas.getByText('Refund policy')).toBeVisible());
  },
};

function browserPage(): string {
  const canvas = document.createElement('canvas');
  canvas.width = 1280;
  canvas.height = 1600;
  const context = canvas.getContext('2d');
  if (context) {
    context.fillStyle = '#f4f4f5';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#18181b';
    context.fillRect(0, 0, canvas.width, 96);
    context.fillStyle = '#d4d4d8';
    for (let row = 0; row < 14; row++) context.fillRect(80, 180 + row * 96, 1120, 56);
  }
  return canvas.toDataURL('image/png').replace('data:image/png;base64,', '');
}

/** A full-page capture starts capped, and opens to its full size. */
export const BrowserScreenshot: Story = {
  args: { tool: tool({ toolName: 'browser_screenshot', args: {} }) },
  loaders: [async () => ({ base64: browserPage() })],
  render: ({ tool: screenshot, ...args }, { loaded }) => (
    <ToolCard {...args} tool={{ ...screenshot, result: { base64: loaded.base64 } }} />
  ),
  play: async ({ canvasElement }) => {
    const canvas = await open(canvasElement);
    await userEvent.click(await canvas.findByRole('button', { name: 'Show full size' }));
    await userEvent.click(canvas.getByRole('button', { name: 'Show smaller' }));
    await expect(canvas.getByRole('button', { name: 'Show full size' })).toBeVisible();
  },
};

const program = `const orders = await tools["shop.list_orders"]({ status: "refund_requested" });
const large = orders.filter(order => order.total > 50000);
console.log(\`\${large.length} large refunds\`);
return large.map(order => order.id);`;

const listOrders = { key: 'k1', tool: 'shop.list_orders', input: { status: 'refund_requested' } };

/** A Code Mode program: its code, the tools it called, what it logged and what it returned. */
export const Program: Story = {
  args: {
    tool: tool({
      toolName: 'execute_typescript',
      args: { code: program },
      result: {
        success: true,
        result: ['ord_8812', 'ord_9120'],
        logs: ['2 large refunds'],
        toolCalls: [{ ...listOrders, status: 'success', durationMs: 340 }],
      },
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = await open(canvasElement);
    await expect(canvas.getByTestId('code-mode-call')).toHaveAttribute('data-call-status', 'success');
    await expect(canvas.getByTestId('code-mode-logs')).toHaveTextContent('2 large refunds');
  },
};

export const ProgramFailed: Story = {
  args: {
    tool: tool({
      toolName: 'execute_typescript',
      args: { code: program },
      status: 'error',
      result: {
        success: false,
        error: { name: 'TypeError', message: 'orders.filter is not a function', line: 2 },
        toolCalls: [{ ...listOrders, status: 'success', durationMs: 340 }],
      },
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = await open(canvasElement);
    await expect(canvas.getByTestId('code-mode-error')).toHaveTextContent(
      'TypeError: orders.filter is not a function (line 2)',
    );
  },
};

/** The program waits on a tool that asked the person something. The answer card draws under the row. */
export const ProgramWaiting: Story = {
  args: {
    tool: tool({ toolName: 'execute_typescript', args: { code: program }, status: 'running' }),
    suspendPayload: {
      type: 'code-mode-suspended',
      checkpoint: 'checkpoint-1',
      call: { key: 'k2', tool: 'ask_user' },
      suspendPayload: { question: 'Refund both orders?' },
      toolCalls: [
        { ...listOrders, status: 'success', durationMs: 340 },
        { key: 'k2', tool: 'ask_user', status: 'suspended', input: { question: 'Refund both orders?' } },
      ],
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = await open(canvasElement);
    const [, waiting] = canvas.getAllByTestId('code-mode-call');
    await expect(waiting).toHaveAttribute('data-call-status', 'suspended');
  },
};
