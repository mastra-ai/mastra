import type { MastraMessagePart } from '@mastra/core/agent-controller';
import { ACCOUNT_SWITCH_PART_TYPE, MODEL_FALLBACK_PART_TYPE } from '@mastra/core/llm/reasoning';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { FactorySession, factorySessionSpies } from '../../../../../../../.storybook/fixtures/factory-session';
import type { FactorySessionProps } from '../../../../../../../.storybook/fixtures/factory-session';
import type { SuspensionPrompt, TimelineEntry } from '../services/transcript';
import { SubmitPlanCard, SubmitPlanCardSkeleton } from './SubmitPlanCard';
import { Transcript } from './Transcript';
import { ApprovalCard, SubagentCard, SuspensionCard } from './TranscriptPromptCards';

type SessionState = Omit<FactorySessionProps, 'spies' | 'children'>;

const spies = factorySessionSpies();
const answerParkedApproval = fn(async () => undefined);

const message = (id: string, role: 'user' | 'assistant', parts: MastraMessagePart[]): TimelineEntry => ({
  kind: 'message',
  id,
  message: { id, role, createdAt: new Date('2026-12-18T09:40:00.000Z'), content: { format: 2, parts } },
});

const text = (value: string): MastraMessagePart => ({ type: 'text', text: value });

const question = message('question', 'user', [text('Add a CSV export to the ledger.')]);

const call = (toolCallId: string, toolName: string, args: Record<string, unknown>, result?: unknown) =>
  message(`message-${toolCallId}`, 'assistant', [
    {
      type: 'tool-invocation',
      toolInvocation:
        result === undefined
          ? { state: 'call', toolCallId, toolName, args }
          : { state: 'result', toolCallId, toolName, args, result },
    },
  ]);

/** The call that stopped for the person, and the prompt it stopped on. */
function asking(
  toolName: string,
  payload: Record<string, unknown>,
  rest: Partial<SuspensionPrompt> = {},
): TimelineEntry[] {
  const toolCallId = `call-${toolName}`;
  return [
    question,
    call(toolCallId, toolName, payload),
    {
      kind: 'suspension',
      id: `prompt-${toolName}`,
      toolCallId,
      toolName,
      args: payload,
      suspendPayload: payload,
      ...rest,
    },
  ];
}

const inSession = (session: SessionState) => ({ session });

const meta = {
  title: 'Factory/Session/Transcript',
  component: Transcript,
  subcomponents: { ApprovalCard, SuspensionCard, SubmitPlanCard, SubagentCard },
  decorators: [
    (Story, { parameters }) => (
      <FactorySession spies={spies} {...parameters.session}>
        <div className="mx-auto w-full max-w-3xl p-4">
          <Story />
        </div>
      </FactorySession>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          "Factory's own cards in a session's transcript: what waits on the person, the plan, notifications and switches of model or account. The rows every host shares are under AI/Transcript, and failed runs under Factory/Session/Run Error.",
      },
    },
  },
} satisfies Meta<typeof Transcript>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A tool call that needs a yes. */
export const Approval: Story = {
  parameters: inSession({
    entries: [
      question,
      {
        kind: 'approval',
        id: 'prompt-approval',
        toolCallId: 'call-push',
        toolName: 'execute_command',
        args: { command: 'git push origin dana/ledger-export' },
      },
    ],
  }),
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: /^Approve/ }));
    await expect(spies.actions.approveTool).toHaveBeenCalledWith('call-push', true);
    await waitFor(() => expect(spies.transcript.resolvePrompt).toHaveBeenCalledWith('prompt-approval'));
  },
};

/** A question with answers to pick from. */
export const Question: Story = {
  parameters: inSession({
    entries: asking('ask_user', {
      question: 'Which separator should the export use?',
      options: [
        { label: 'Comma', description: 'Opens in most spreadsheets', recommended: true },
        { label: 'Semicolon', description: 'Common in French Excel' },
      ],
    }),
  }),
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('radio', { name: /Semicolon/ }));
    await waitFor(() => expect(spies.actions.respondToSuspension).toHaveBeenCalledWith('call-ask_user', 'Semicolon'));
  },
};

/** The agent asks to read outside its workspace. */
export const AccessRequest: Story = {
  parameters: inSession({
    entries: asking('request_access', { path: '/srv/shared/ledger', reason: 'Read last month’s exports' }),
  }),
  play: async ({ canvasElement }) => {
    const request = within(canvasElement).getByRole('group', { name: 'Access request' });
    await expect(within(request).getByText('Reason: Read last month’s exports')).toBeVisible();
    await userEvent.click(within(request).getByRole('button', { name: 'Allow access to /srv/shared/ledger' }));
    await expect(spies.actions.respondToSuspension).toHaveBeenCalledWith('call-request_access', 'Yes');
  },
};

/** A tool that says what answer it takes gets a form for it. */
export const AnswerForm: Story = {
  parameters: inSession({
    entries: asking(
      'pick_period',
      { question: 'Which month should the export cover?' },
      {
        resumeSchema: JSON.stringify({
          type: 'object',
          properties: { month: { type: 'string', description: 'Month, for example 2026-11' } },
          required: ['month'],
        }),
      },
    ),
  }),
  play: async ({ canvasElement }) => {
    const card = within(within(canvasElement).getByRole('group', { name: 'pick_period is waiting for input' }));
    await userEvent.type(await card.findByRole('textbox', { name: /^Month/ }), '2026-11');
    await userEvent.click(card.getByRole('button', { name: 'Resume' }));
    await waitFor(() =>
      expect(spies.actions.respondToSuspension).toHaveBeenCalledWith('call-pick_period', { month: '2026-11' }),
    );
  },
};

const plan = {
  title: 'Ledger CSV export',
  path: '.plans/ledger-export.md',
  plan: '1. Add an export route\n2. Stream the rows as CSV\n3. Cover both with tests',
};

export const PlanToReview: Story = {
  parameters: inSession({ entries: asking('submit_plan', plan) }),
  play: async ({ canvasElement }) => {
    const card = within(within(canvasElement).getByRole('group', { name: 'Plan approval' }));
    await expect(card.getByText('Ledger CSV export')).toBeVisible();
    await userEvent.click(card.getByRole('button', { name: 'Approve the plan and build it' }));
    await expect(spies.actions.respondToSuspension).toHaveBeenCalledWith('call-submit_plan', {
      action: 'approved',
      ...plan,
    });
  },
};

/** The plan stays in the transcript with the feedback the person sent it back with. */
export const PlanSentBack: Story = {
  parameters: inSession({
    entries: [
      question,
      call('call-plan', 'submit_plan', plan, {
        submittedPlan: { ...plan, feedback: 'Stream the rows instead of buffering them.' },
      }),
    ],
  }),
  play: async ({ canvasElement }) => {
    const card = within(within(canvasElement).getByRole('group', { name: 'Plan approval' }));
    await expect(card.getByRole('note', { name: 'Plan feedback' })).toHaveTextContent('Stream the rows');
    await expect(card.queryByRole('button', { name: 'Reject the plan' })).not.toBeInTheDocument();
  },
};

/** The call names only the plan's file: the host reads it first. */
export const PlanLoading: Story = {
  render: () => <SubmitPlanCardSkeleton input={{ path: plan.path }} />,
};

/** The file couldn't be read, so the plan can be sent back but not approved. */
export const PlanUnavailable: Story = {
  parameters: inSession({ entries: asking('submit_plan', { path: plan.path }) }),
  play: async ({ canvasElement }) => {
    const card = within(within(canvasElement).getByRole('group', { name: 'Plan approval' }));
    await expect(card.getByRole('note')).toHaveTextContent('The plan could not be loaded');
    await expect(card.getByRole('button', { name: 'Approve the plan and build it' })).toBeDisabled();
    await expect(card.getByRole('button', { name: 'Reject the plan' })).toBeEnabled();
  },
};

export const Subagents: Story = {
  parameters: inSession({
    entries: [
      question,
      {
        kind: 'subagent',
        id: 'subagent-explore',
        toolCallId: 'call-explore',
        agentType: 'explore',
        task: 'Find where the ledger rows are loaded',
        modelId: 'anthropic/claude-haiku-4-5',
        done: true,
      },
      {
        kind: 'subagent',
        id: 'subagent-tests',
        toolCallId: 'call-tests',
        agentType: 'execute',
        task: 'Write the export tests',
        modelId: 'anthropic/claude-sonnet-4-5',
        done: false,
      },
    ],
  }),
};

const repository = 'acme/ledger';

/** News from the session's pull requests, one by one and as a count of what is waiting to be read. */
export const Notifications: Story = {
  parameters: inSession({
    entries: [
      {
        kind: 'notification',
        id: 'opened',
        source: 'github',
        notifKind: 'pull-request',
        message: 'Pull request #128 was opened',
        metadata: { action: 'opened', repository, pullRequestNumber: 128 },
      },
      {
        kind: 'notification',
        id: 'review',
        source: 'github',
        notifKind: 'review',
        message: 'Priya Shah requested changes on #128',
        metadata: { repository, pullRequestNumber: 128 },
      },
      {
        kind: 'notification',
        id: 'merged',
        source: 'github',
        notifKind: 'pull-request-merged',
        message: 'Pull request #128 was merged',
        metadata: { repository, pullRequestNumber: 128 },
      },
      {
        kind: 'notification_summary',
        id: 'summary',
        message: '3 notifications are waiting',
        pending: 3,
        bySource: { github: 2, linear: 1 },
        byPriority: { high: 1 },
        notificationIds: [],
      },
    ],
  }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('group', { name: 'Notification summary' })).toHaveTextContent('3 new');
    await userEvent.click(canvas.getByRole('button', { name: /requested changes on #128/ }));
    await expect(await canvas.findByRole('link', { name: /^Open on GitHub: Priya Shah/ })).toHaveAttribute(
      'href',
      'https://github.com/acme/ledger/pull/128',
    );
  },
};

/** Another session waits on a yes or no, which can be given from here. */
export const WaitingSession: Story = {
  parameters: inSession({
    hostData: { parkedSessionIds: ['session-import'], answerParkedApproval },
    entries: [
      {
        kind: 'notification',
        id: 'waiting',
        source: 'factory-session',
        notifKind: 'approval',
        message: 'Ledger import wants to run `pnpm db:migrate`',
        attributes: {
          'from-session': 'session-import',
          'from-thread': 'session-import',
          'waiting-for': 'approval',
          'tool-call-id': 'call-migrate',
        },
      },
    ],
  }),
  play: async ({ canvasElement }) => {
    const waiting = within(within(canvasElement).getByRole('group', { name: 'Waiting session' }));
    await expect(waiting.getByRole('button', { name: 'Decline' })).toBeVisible();
    await expect(waiting.getByRole('link', { name: 'Open session' })).toBeVisible();
    await userEvent.click(waiting.getByRole('button', { name: 'Approve' }));
    await expect(answerParkedApproval).toHaveBeenCalledWith('session-import', 'approve', 'call-migrate');
    await expect(await waiting.findByRole('status')).toHaveTextContent('Approved');
  },
};

const at = '2026-12-18T09:41:00.000Z';

/** The run moved to another account of the provider, then to the route's next model. */
export const RoutingSwitches: Story = {
  parameters: inSession({
    entries: [
      question,
      message('switched', 'assistant', [
        {
          type: ACCOUNT_SWITCH_PART_TYPE,
          data: {
            provider: 'anthropic',
            from: { id: 'account-1', label: 'Claude Max (Dana)' },
            to: { id: 'account-2', label: 'Claude Max (Acme)' },
            reason: 'rate-limit',
            at,
          },
        },
        {
          type: MODEL_FALLBACK_PART_TYPE,
          data: {
            from: { entryId: 'route-1', label: 'anthropic/claude-sonnet-4-5' },
            to: { entryId: 'route-2', label: 'openai/gpt-5' },
            reason: 'pool-exhausted',
            failure: { kind: 'rate_limited' },
            at,
          },
        },
        text('The ledger page now has an Export button.'),
      ]),
    ],
  }),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText(/is rate-limited, switched to/)).toBeVisible();
  },
};
