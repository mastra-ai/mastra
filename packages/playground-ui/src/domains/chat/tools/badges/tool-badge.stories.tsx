import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { StudioToolCall, toolCallSpies } from '../../../../../.storybook/fixtures/chat/tool-call';
import { ToolBadge } from './tool-badge';
import { ToolResumeAnswer } from './tool-resume-answer';

const actions = toolCallSpies();

const meta = {
  title: 'AI/Tools/Badges/Tool Badge',
  component: ToolBadge,
  args: {
    toolName: 'get_order',
    toolCallId: 'call-order',
    args: { orderId: 'ord_8812', include: ['items', 'refunds'] },
    result: undefined,
    toolOutput: [],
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
          'The row Studio’s chat draws for any tool call without a dedicated badge, with the props `ToolCard` passes it. The call’s arguments and result open below the row; a suspended call shows what it is waiting for. Approval states are in AI/Tools/Approval.',
      },
    },
  },
} satisfies Meta<typeof ToolBadge>;

export default meta;
type Story = StoryObj<typeof meta>;

const toggle = (canvasElement: HTMLElement) => within(canvasElement).getByRole('button', { expanded: false });

/** The chat is still running and the call has no result yet. */
export const Running: Story = {
  args: { status: 'running' },
  play: async ({ canvasElement }) => {
    const badge = within(canvasElement).getByTestId('tool-badge');
    await expect(badge).toHaveTextContent('Get order');
    await userEvent.click(toggle(canvasElement));
    await expect(within(canvasElement).getByTestId('tool-args')).toHaveTextContent('ord_8812');
  },
};

export const Completed: Story = {
  args: {
    result: { id: 'ord_8812', status: 'refunded', total: 4200, currency: 'usd' },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByTestId('tool-args')).not.toBeInTheDocument();
    await userEvent.click(toggle(canvasElement));
    await expect(canvas.getByTestId('tool-args')).toHaveTextContent('"orderId": "ord_8812"');
    await expect(canvas.getByTestId('tool-badge')).toHaveTextContent('refunded');
  },
};

/** `state: output-error`: `ToolCard` passes the error text as the result and an error status. */
export const Failed: Story = {
  args: {
    status: 'error',
    result: 'Order ord_8812 was not found.',
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(toggle(canvasElement));
    await expect(within(canvasElement).getByTestId('tool-badge')).toHaveTextContent('Order ord_8812 was not found.');
  },
};

/** Suspended without a resume schema: the row opens on its own and shows what the tool suspended with. */
export const Suspended: Story = {
  args: {
    suspendPayload: { reason: 'Refunds over $500 need a manager.', amount: 720 },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Suspend payload')).toBeVisible();
    await expect(canvas.getByTestId('tool-suspend-payload')).toHaveTextContent('Refunds over $500 need a manager.');
  },
};

const refundSchema = {
  type: 'object',
  properties: {
    approved: { type: 'boolean' },
    note: { type: 'string' },
  },
  required: ['approved'],
};

/** Suspended with a resume schema, while the run can still be resumed: the answer form takes the resume data. */
export const AwaitingAnswer: Story = {
  args: {
    toolName: 'issue_refund',
    args: { orderId: 'ord_8812', amount: 720 },
    suspendPayload: { message: 'Refunds over $500 need a manager.', resumeSchema: JSON.stringify(refundSchema) },
    resumeAnswer: schema => (
      <ToolResumeAnswer
        schema={schema}
        onResume={async resumeData => {
          await actions.approveToolcall('call-order', resumeData);
        }}
      />
    ),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    // The question without the schema it carried for the form.
    const question = canvas.getByTestId('tool-resume-payload');
    await expect(question).toHaveTextContent('Refunds over $500 need a manager.');
    await expect(question).not.toHaveTextContent('resumeSchema');
    await expect(canvas.queryByText('Suspend payload')).not.toBeInTheDocument();
    await expect(canvas.getByRole('region', { name: 'Answer Issue refund' })).toBeVisible();
    await userEvent.click(canvas.getByRole('checkbox', { name: 'Approved (required)' }));
    await userEvent.type(canvas.getByRole('textbox', { name: 'Note' }), 'Approved by Dana');
    await userEvent.click(canvas.getByRole('button', { name: 'Resume' }));
    await waitFor(() =>
      expect(actions.approveToolcall).toHaveBeenCalledWith('call-order', { approved: true, note: 'Approved by Dana' }),
    );
  },
};

/** A tool that streamed output records: they show under the result. */
export const WithToolOutput: Story = {
  args: {
    toolName: 'sync_inventory',
    args: { warehouse: 'eu-west' },
    result: { synced: 2 },
    toolOutput: [{ toolId: 'sku-1001' }, { toolId: 'sku-1002' }],
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(toggle(canvasElement));
    await expect(within(canvasElement).getByText('Tool output')).toBeVisible();
    await expect(within(canvasElement).getByTestId('tool-output')).toHaveTextContent('sku-1002');
  },
};

/**
 * An agent or workflow call that went to the background (`ToolCard`'s `background` kind): no arguments row, the
 * placeholder result until the task finishes.
 */
export const BackgroundAgentCall: Story = {
  args: {
    toolName: 'researcher',
    args: { prompt: 'Summarise last week’s refunds' },
    result: { message: 'Background task started' },
    withoutArgs: true,
    status: 'running',
    backgroundTaskId: 'task-1',
    backgroundTaskStatus: 'running',
  },
  play: async ({ canvasElement }) => {
    const badge = within(canvasElement).getByTestId('tool-badge');
    await expect(badge).toHaveAttribute('data-status', 'running');
    await expect(badge).toHaveTextContent('Researcher');
    // Nothing to open: the arguments stay with the task, and the placeholder result has no body.
    await expect(within(canvasElement).queryByRole('button', { expanded: false })).not.toBeInTheDocument();
  },
};
