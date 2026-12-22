import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { StudioToolCall, toolCallSpies } from '../../../../../.storybook/fixtures/chat/tool-call';
import { AskUserBadge } from './ask-user-badge';

const actions = toolCallSpies();
const toolCallId = 'call-ask';

const meta = {
  title: 'AI/Tools/Badges/Ask User Badge',
  component: AskUserBadge,
  args: {
    toolCallId,
    result: undefined,
    suspendPayload: {
      question: 'Which environment should the refund script run in?',
      selectionMode: 'single_select',
      options: [
        { label: 'Staging', description: 'A copy of production, refreshed nightly.', recommended: true },
        { label: 'Production' },
      ],
    },
  },
  decorators: [
    (Story, { parameters }) => (
      <StudioToolCall
        actions={actions}
        isRunning={parameters.isRunning}
        toolCallApprovals={parameters.answered ? { [toolCallId]: { status: 'approved' } } : {}}
      >
        <Story />
      </StudioToolCall>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'Studio’s card for an `ask_user` call the run is suspended on (`AskUserTool`). An answer resumes the call through the chat’s `approveToolcall` with the answer as resume data.',
      },
    },
  },
} satisfies Meta<typeof AskUserBadge>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Waiting: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('radio', { name: /Staging/ }));
    await expect(actions.approveToolcall).toHaveBeenCalledWith(toolCallId, 'Staging');
  },
};

export const FreeText: Story = {
  args: { suspendPayload: { question: 'What should the refund note to the customer say?' } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByRole('textbox'), 'Sorry for the delay with your order{Enter}');
    await expect(actions.approveToolcall).toHaveBeenCalledWith(toolCallId, 'Sorry for the delay with your order');
  },
};

/** The chat is busy resuming: the card is disabled and says so. */
export const Submitting: Story = {
  parameters: { isRunning: true },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('status')).toHaveTextContent('Submitting…');
  },
};

/** Answered in this session: the call's approval is recorded before its result arrives. */
export const Answered: Story = {
  parameters: { answered: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Answered')).toBeVisible();
    await expect(canvas.queryByRole('radio', { name: /Staging/ })).not.toBeInTheDocument();
  },
};

/** Read back from history: the call's result replaces the controls. */
export const WithResult: Story = {
  args: { result: { content: 'User answered: Staging' } },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('status')).toHaveTextContent('User answered: Staging');
  },
};
