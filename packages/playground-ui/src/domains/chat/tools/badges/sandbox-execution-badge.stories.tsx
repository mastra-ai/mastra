import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { StudioToolCall, toolCallSpies } from '../../../../../.storybook/fixtures/chat/tool-call';
import type { DataMessagePart } from '../tool-card';
import { SandboxExecutionBadge } from './sandbox-execution-badge';

const actions = toolCallSpies();
const toolCallId = 'call-command';

// The data parts a workspace's `execute_command` writes while it runs, keyed to the call.
const workspace: DataMessagePart = {
  type: 'data',
  name: 'workspace-metadata',
  data: {
    toolCallId,
    id: 'ws-support',
    name: 'Support workspace',
    sandbox: { name: 'e2b-sandbox', provider: 'e2b', status: 'running' },
  },
};
const stdout = (output: string, timestamp: number): DataMessagePart => ({
  type: 'data',
  name: 'sandbox-stdout',
  data: { toolCallId, output, timestamp },
});
const exit = (data: Record<string, unknown>): DataMessagePart => ({
  type: 'data',
  name: 'sandbox-exit',
  data: { toolCallId, ...data },
});

const testOutput = [
  stdout('> vitest run\n', Date.now() - 4000),
  stdout(' ✓ src/tools/refund.test.ts (3 tests) 41ms\n', Date.now() - 2000),
];

const meta = {
  title: 'AI/Tools/Badges/Sandbox Execution Badge',
  component: SandboxExecutionBadge,
  args: {
    toolName: 'mastra_workspace_execute_command',
    toolCallId,
    args: { command: 'pnpm test', description: 'Run the unit tests' },
    result: undefined,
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
          'Studio’s row for a workspace command, as `ToolCard` draws it for `sandbox` calls: the sandbox it ran in, streamed output, then its exit status and duration, all read from the call’s data parts.',
      },
    },
  },
} satisfies Meta<typeof SandboxExecutionBadge>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Output streams in under the command while the elapsed time counts up beside the sandbox. */
export const Running: Story = {
  args: { status: 'running', dataParts: [workspace, ...testOutput] },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('link', { name: /e2b-sandbox/ })).toHaveAttribute('href', '/workspaces/ws-support');
    await expect(canvas.getByTestId('sandbox-execution-badge')).toHaveAttribute('data-status', 'running');
    await userEvent.click(canvas.getByRole('button', { expanded: false }));
    await expect(canvas.getByTestId('sandbox-execution-badge')).toHaveTextContent('refund.test.ts');
  },
};

export const Succeeded: Story = {
  args: {
    dataParts: [workspace, ...testOutput, exit({ exitCode: 0, success: true, executionTimeMs: 4210 })],
    result: 'Tests passed',
  },
  play: async ({ canvasElement }) => {
    const badge = within(canvasElement).getByTestId('sandbox-execution-badge');
    await expect(badge).toHaveTextContent('4.21s');
    await expect(badge).not.toHaveTextContent('exit 0');
  },
};

/** A non-zero exit: `ToolCard` marks the row as an error from the exit part alone. */
export const FailedExit: Story = {
  args: {
    status: 'error',
    dataParts: [
      workspace,
      stdout(' ✗ src/tools/refund.test.ts > refunds an expired order\n', Date.now() - 1000),
      exit({ exitCode: 1, success: false, executionTimeMs: 3800 }),
    ],
  },
  play: async ({ canvasElement }) => {
    const badge = within(canvasElement).getByTestId('sandbox-execution-badge');
    await expect(badge).toHaveAttribute('data-status', 'error');
    await expect(badge).toHaveTextContent('exit 1');
  },
};

export const Killed: Story = {
  args: {
    status: 'error',
    dataParts: [workspace, exit({ exitCode: 137, success: false, executionTimeMs: 30000, killed: true })],
  },
  play: async ({ canvasElement }) => {
    const badge = within(canvasElement).getByTestId('sandbox-execution-badge');
    await expect(badge).toHaveTextContent('killed');
    await expect(badge).not.toHaveTextContent('exit 137');
  },
};

/** A command that needs approval opens with its full arguments and the decision buttons. */
export const AwaitingApproval: Story = {
  args: {
    args: { command: 'rm -rf node_modules && pnpm install' },
    toolApprovalMetadata: {
      toolCallId,
      toolName: 'mastra_workspace_execute_command',
      args: { command: 'rm -rf node_modules && pnpm install' },
      runId: 'run-1',
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Approve mastra_workspace_execute_command' }));
    await expect(actions.approveToolcall).toHaveBeenCalledWith(toolCallId);
  },
};
