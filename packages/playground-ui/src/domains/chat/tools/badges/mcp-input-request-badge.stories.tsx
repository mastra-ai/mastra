import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { StudioToolCall, toolCallSpies } from '../../../../../.storybook/fixtures/chat/tool-call';
import type { McpInputRequestPayload } from '../mcp-input-request';
import { ForegroundMcpInputRequest } from './mcp-input-request-badge';

const actions = toolCallSpies();
const toolCallId = 'call-pr';

const formRequest: McpInputRequestPayload = {
  type: 'mcp-input-request',
  serverName: 'GitHub',
  toolName: 'create_pull_request',
  taskId: 'task-1',
  createdAt: '2026-05-29T00:00:00.000Z',
  requests: {
    branch: {
      method: 'elicitation/create',
      params: {
        message: 'Which branch should the pull request target?',
        requestedSchema: {
          type: 'object',
          properties: { base: { type: 'string', enum: ['main', 'release'] } },
          required: ['base'],
        },
      },
    },
  },
};

const urlRequest: McpInputRequestPayload = {
  ...formRequest,
  requests: {
    login: {
      method: 'elicitation/create',
      params: { mode: 'url', message: 'Sign in to GitHub to continue.', url: 'https://github.com/login/device' },
    },
  },
};

const meta = {
  title: 'AI/Tools/Badges/MCP Input Request',
  component: ForegroundMcpInputRequest,
  args: { toolCallId, payload: formRequest },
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
          'The questions an MCP server asks while a task-backed tool call waits (`ToolCard`’s `mcp_input_request` kind), drawn under the call’s row. Every request needs an answer; they are sent together to resume the run.',
      },
    },
  },
} satisfies Meta<typeof ForegroundMcpInputRequest>;

export default meta;
type Story = StoryObj<typeof meta>;

export const FormRequest: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('GitHub needs input to continue create_pull_request')).toBeVisible();
    await expect(canvas.getByText('Which branch should the pull request target?')).toBeVisible();
    await expect(canvas.getByRole('combobox', { name: 'Base (required)' })).toBeVisible();
    for (const action of ['Accept', 'Decline', 'Cancel'])
      await expect(canvas.getByRole('button', { name: action })).toBeVisible();
  },
};

export const UrlRequest: Story = {
  args: { payload: urlRequest },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Sign in to GitHub to continue.')).toBeVisible();
    await expect(canvas.getByRole('link', { name: /github\.com|Open/i })).toHaveAttribute(
      'href',
      'https://github.com/login/device',
    );
  },
};

/** Declining a request answers it: with one request, the answer resumes the call at once. */
export const Decline: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Decline' }));
    await waitFor(() =>
      expect(actions.approveToolcall).toHaveBeenCalledWith(toolCallId, {
        inputResponses: { branch: { action: 'decline' } },
      }),
    );
  },
};

export const Cancel: Story = {
  args: { payload: urlRequest },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(actions.approveToolcall).toHaveBeenCalledWith(toolCallId, {
        inputResponses: { login: { action: 'cancel' } },
      }),
    );
  },
};

/** A network run resumes through its own route, which can't carry the answers yet: the questions show read-only. */
export const InNetworkRun: Story = {
  args: { isNetwork: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() =>
      expect(canvas.getByText("Studio can't answer this request in a network run yet.")).toBeVisible(),
    );
    await expect(canvas.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  },
};

/** History: the request shows without a way to answer it. */
export const ReadOnly: Story = {
  args: { readOnly: true },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  },
};
