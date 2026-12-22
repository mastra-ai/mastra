import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { ToolApproval } from './tool-approval';
import type { ToolApprovalProps, ToolApprovalStatusProps } from './tool-approval';
import { ToolCallProvider } from '@/domains/chat/context/tool-call-context';
import { ToolBadge } from '@/domains/chat/tools/badges/tool-badge';

const toolArguments = { path: 'src/agent.ts', content: 'export const agent = createAgent({ name: "Assistant" });' };

/** `status` drives the Studio examples' approval state; ToolApproval itself is always pending. */
type ToolApprovalStoryArgs = ToolApprovalProps & Pick<ToolApprovalStatusProps, 'status'>;

const meta = {
  title: 'AI/Tools/Approval',
  component: ToolApproval,
  args: {
    toolName: 'write_file',
    args: toolArguments,
    onApprove: fn(),
    onDecline: fn(),
  },
  argTypes: {
    toolName: { description: 'Tool name shown in the heading and accessible action names.' },
    args: { description: 'Full tool arguments, rendered as shared tool details or a file preview.', control: 'object' },
    disabled: { description: 'Blocks both decisions while the consumer is busy.', control: 'boolean' },
    autoFocus: { description: 'Focuses Approve on mount, as Factory does for a new request.', control: 'boolean' },
    status: {
      description: 'Studio examples only: a decision replaces the actions with a status badge.',
      control: 'select',
      options: [undefined, 'approved', 'declined'],
    },
  },
  decorators: [
    Story => (
      <div className="mx-auto w-full max-w-xl p-4">
        <Story />
      </div>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'One approval component for Factory and Studio. ToolApproval frames a standalone pending request in the shared activity layout with the tool argument preview; the consumer drops it once decided. Tools that already have their own activity compose the parts instead: ToolApprovalStatus beside the tool name, ToolApprovalActions in the details. Pending requests stay expanded; a decision removes the actions and the status stays visible when Studio details are collapsed. Consumers own requests, errors, and status (including optimistic updates and rollback). Studio integration examples below use the real tool badge and routing provider with callback spies; transport behavior is covered by application tests.',
      },
    },
  },
} satisfies Meta<ToolApprovalStoryArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Pending: Story = {
  play: async ({ canvasElement, args }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: `Approve ${args.toolName}` }));
    await expect(args.onApprove).toHaveBeenCalledOnce();
    await expect(args.onDecline).not.toHaveBeenCalled();
  },
};

/** The decision is on its way, so both buttons are off. */
export const Submitting: Story = {
  args: { disabled: true },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('button', { name: `Approve ${args.toolName}` })).toBeDisabled();
    await expect(canvas.getByRole('button', { name: `Decline ${args.toolName}` })).toBeDisabled();
  },
};

/** Approve takes focus, and Tab moves on to Decline. */
export const Keyboard: Story = {
  args: { autoFocus: true },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('button', { name: `Approve ${args.toolName}` })).toHaveFocus();
    await userEvent.tab();
    await expect(canvas.getByRole('button', { name: `Decline ${args.toolName}` })).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect(args.onDecline).toHaveBeenCalledOnce();
    await expect(args.onApprove).not.toHaveBeenCalled();
  },
};

export const LongToolName: Story = {
  args: { toolName: 'workspace_production_database_migration_apply_pending_schema_changes' },
};

/** A call without arguments shows only the decision. */
export const WithoutDetails: Story = { args: { args: undefined } };

const expectDecided = (status: 'Approved' | 'Declined'): NonNullable<Story['play']> =>
  async function decidedPlay({ canvasElement, args }) {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('status')).toHaveTextContent(status);
    await expect(canvas.queryByRole('button', { name: `Approve ${args.toolName}` })).not.toBeInTheDocument();
    await expect(canvas.queryByRole('button', { name: `Decline ${args.toolName}` })).not.toBeInTheDocument();
  };

// Exercise Studio's real adapter here; its stream/generate/network dispatch is covered by its unit tests.
function StudioApproval({
  mode = 'stream',
  ...props
}: ToolApprovalStoryArgs & { mode?: 'stream' | 'generate' | 'network' }) {
  return (
    <ToolCallProvider
      approveToolcall={props.onApprove}
      declineToolcall={props.onDecline}
      approveToolcallGenerate={props.onApprove}
      declineToolcallGenerate={props.onDecline}
      approveNetworkToolcall={props.onApprove}
      declineNetworkToolcall={props.onDecline}
      isRunning={props.disabled ?? false}
      toolCallApprovals={props.status ? { 'write-file-1': { status: props.status } } : {}}
      networkToolCallApprovals={props.status ? { [`run-1-${props.toolName}`]: { status: props.status } } : {}}
    >
      <ToolBadge
        toolCallId="write-file-1"
        toolName={props.toolName}
        args={toolArguments}
        result={undefined}
        toolOutput={[]}
        toolCalled={false}
        toolApprovalMetadata={{
          toolCallId: 'write-file-1',
          toolName: props.toolName,
          args: toolArguments,
          runId: 'run-1',
        }}
        isNetwork={mode === 'network'}
        metadata={{ mode: mode === 'generate' ? 'generate' : 'stream' }}
      />
    </ToolCallProvider>
  );
}

/** Studio: the request sits inside the tool's own row. */
export const EmbeddedInToolDetails: Story = {
  name: 'Embedded in tool details (Studio)',
  render: args => <StudioApproval {...args} />,
  play: async context => {
    const canvas = within(context.canvasElement);
    await expect(canvas.queryByRole('button', { expanded: true })).not.toBeInTheDocument();
    await expect(canvas.getByRole('status')).toHaveTextContent('Approval required');
    await Pending.play?.(context);
  },
};

/** The same request for a reply that doesn't stream. */
export const StudioGenerate: Story = {
  render: args => <StudioApproval {...args} mode="generate" />,
  play: Pending.play,
};

/** The same request from an agent network. */
export const StudioNetwork: Story = {
  render: args => <StudioApproval {...args} mode="network" />,
  play: async ({ canvasElement, args }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: `Decline ${args.toolName}` }));
    await expect(args.onDecline).toHaveBeenCalledOnce();
    await expect(args.onApprove).not.toHaveBeenCalled();
  },
};

export const StudioSubmitting: Story = {
  args: { disabled: true },
  render: EmbeddedInToolDetails.render,
  play: Submitting.play,
};

/** Once approved, the buttons go and the row says so. */
export const StudioApproved: Story = {
  args: { status: 'approved' },
  render: EmbeddedInToolDetails.render,
  play: async context => {
    await expectDecided('Approved')(context);
    const canvas = within(context.canvasElement);
    await userEvent.click(canvas.getByRole('button', { expanded: true }));
    await expect(canvas.getByRole('status')).toBeVisible();
    await expect(canvas.getByRole('button', { expanded: false })).toBeVisible();
  },
};

/** Once declined, the buttons go and the row says so. */
export const StudioNetworkDeclined: Story = {
  args: { status: 'declined' },
  render: StudioNetwork.render,
  play: expectDecided('Declined'),
};
