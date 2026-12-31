import type { MastraDBMessage, MastraMessagePart } from '@mastra/core/agent/message-list';
import { JSON_RENDER_STATE } from '@mastra/json-render/studio';
import { MastraReactProvider } from '@mastra/react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { StudioToolCall, toolCallSpies } from '../../../../.storybook/fixtures/chat/tool-call';
import { BranchForkMarker } from './branch-fork-marker';
import { BranchFromMessageAction } from './branch-from-message-action';
import { MessageRow } from './message-row';
import { ChatMessagesContext, ChatRunningContext, ChatSendContext } from '@/domains/chat/context/chat-context';
import { GatewayCreditsProvider } from '@/domains/llm/gateway-credits';
import { GATEWAY_CREDITS_ERROR } from '@/domains/llm/gateway-credits-context';
import { LinkComponentProvider, useLinkComponent } from '@/lib/framework';

const createdAt = new Date('2026-12-15T09:30:00.000Z');
const RUN_ID = 'run-1';

type Metadata = MastraDBMessage['content']['metadata'];

const userMessage = (text: string, metadata?: Metadata): MastraDBMessage => ({
  id: 'question',
  role: 'user',
  createdAt,
  content: { format: 2, parts: [{ type: 'text', text }], metadata },
});

const reply = (parts: MastraMessagePart[], metadata?: Metadata, id = 'reply'): MastraDBMessage => ({
  id,
  role: 'assistant',
  createdAt,
  content: { format: 2, parts, metadata: { runId: RUN_ID, ...metadata } },
});

const text = (value: string): MastraMessagePart => ({ type: 'text', text: value });

const settledCall = (
  toolCallId: string,
  toolName: string,
  args: Record<string, string>,
  result: string,
): MastraMessagePart => ({
  type: 'tool-invocation',
  toolInvocation: { state: 'result', toolCallId, toolName, args, result },
});

const ANSWER = 'Order 4812 left the warehouse this morning and should arrive on **Thursday**.';
const model = { custom: { modelMetadata: { modelProvider: 'openai', modelId: 'gpt-5.5' } } };

const readOrder = settledCall('order', 'lookup_order', { id: '4812' }, 'Shipped');
const readPolicy = settledCall('policy', 'view', { path: 'docs/shipping.md' }, 'Orders ship within a day.');
const trackParcel = settledCall('track', 'track_parcel', { parcel: 'ZX-90' }, 'Out for delivery Thursday');

const specPatch = (path: string, value: unknown): MastraMessagePart => ({
  type: 'data-spec',
  data: { type: 'patch', patch: { op: 'add', path, value } },
});

const returnForm = [
  specPatch('/root', 'card'),
  specPatch('/elements/card', {
    type: 'Card',
    props: { title: 'Return order 4812', description: 'We send the label to this address.' },
    children: ['email', 'submit'],
  }),
  specPatch('/elements/email', {
    type: 'Input',
    props: { label: 'Email', value: { $bindState: '/email' }, type: 'email' },
    children: [],
  }),
  specPatch('/elements/submit', {
    type: 'Button',
    props: { label: 'Request label' },
    on: { press: { action: 'sendMessage', params: { message: 'Send me the return label' } } },
    children: [],
  }),
  specPatch('/state/email', 'ada@example.com'),
];

const toolCall = toolCallSpies();
const send = fn();
const onAddCredits = fn();
const onBranch = fn();

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
/** The only request a row makes: which tools are MCP Apps. */
const noMcpServers = async () => Response.json({ servers: [], totalCount: 0 });

const meta = {
  title: 'AI/Messages/Message Row',
  component: MessageRow,
  decorators: [
    (Story, { args, parameters }) => (
      <MastraReactProvider baseUrl="http://localhost:4111" customFetch={noMcpServers}>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <GatewayCreditsProvider credits={{ outOfCredits: true, onAddCredits }}>
              <ChatMessagesContext.Provider value={{ messages: [args.message, ...(parameters.later ?? [])] }}>
                <ChatSendContext.Provider value={{ send }}>
                  <ChatRunningContext.Provider
                    value={{
                      isRunning: Boolean(parameters.running),
                      activeRunId: RUN_ID,
                      cancelRun: fn(),
                      canSendWhileStreaming: false,
                    }}
                  >
                    <StudioToolCall actions={toolCall} isRunning={Boolean(parameters.running)}>
                      <Story />
                    </StudioToolCall>
                  </ChatRunningContext.Provider>
                </ChatSendContext.Provider>
              </ChatMessagesContext.Provider>
            </GatewayCreditsProvider>
          </MemoryRouter>
        </QueryClientProvider>
      </MastraReactProvider>
    ),
  ],
  args: { message: reply([text(ANSWER)]) },
  argTypes: {
    hasModelList: { description: 'Names the model that wrote the reply, for agents whose model can change.' },
    onReadAloud: { description: 'Adds Read aloud, when the agent has a voice.' },
    footer: { description: "The host's own actions on the message, such as branching the thread from it." },
  },
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          "One message of Studio's chat, from what the memory stores: its text, reasoning, tool calls, signals and errors each draw with their own renderer. Traces draw the same row through `MessageRowView`, with recorded tool cards.",
      },
    },
  },
} satisfies Meta<typeof MessageRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const UserMessage: Story = { args: { message: userMessage('Where is order 4812?') } };

const top = (element: Element) => element.getBoundingClientRect().top;
const bottom = (element: Element) => element.getBoundingClientRect().bottom;

/** Text keeps 12px from the tool row or text next to it. A part that draws nothing adds no room, and neither end does. */
export const TextRhythm: Story = {
  render: () => (
    <div className="flex flex-col gap-4">
      {[
        reply([text('Before'), readOrder, text('After'), text('Again')], undefined, 'spaced'),
        reply([text(''), readOrder, text('After'), text('\n\n')], undefined, 'blank'),
        reply([text('Before'), settledCall('memory', 'updateWorkingMemory', {}, 'ok')], undefined, 'hidden'),
      ].map(message => (
        <MessageRow key={message.id} message={message} />
      ))}
    </div>
  ),
  play: async ({ canvasElement }) => {
    const drawn = async (id: string) => {
      const message = canvasElement.querySelector(`[data-message-id="${id}"]`);
      const content = message?.querySelector('[data-slot="message-content"]');
      if (!message || !content) throw new Error(`Missing the ${id} reply`);
      const parts = Array.from(content.children).filter(part => part.getBoundingClientRect().height > 0);
      await expect(top(parts[0] ?? content)).toBe(top(message));
      await expect(bottom(parts.at(-1) ?? content)).toBe(bottom(message));
      return parts.slice(1).map((part, index) => top(part) - bottom(parts[index] ?? part));
    };

    await waitFor(async () => expect(await drawn('spaced')).toEqual([12, 12, 12]));
    await expect(await drawn('blank')).toEqual([12]);
    await expect(await drawn('hidden')).toEqual([]);
  },
};

/** Sent while the agent works on something else, and waiting for it to be read. */
export const PendingUserMessage: Story = {
  args: { message: userMessage('Also check order 4813.', { status: 'pending' }) },
};

/** A skill the person started from the composer. It opens onto the instructions the agent received. */
export const SkillInvocation: Story = {
  args: {
    message: userMessage(
      '<skill name="track-order">\nLook the order up, then its parcel.\n\nARGUMENTS: 4812\n</skill>',
    ),
  },
  play: async ({ canvasElement }) => {
    const skill = within(canvasElement).getByRole('group', { name: 'Skill: track-order' });
    await userEvent.click(within(skill).getByRole('button'));
    await waitFor(() => expect(within(skill).getByText('Look the order up, then its parcel.')).toBeVisible());
  },
};

/** Context a processor put in the person's turn shows as a line, not as their words. */
export const SystemReminder: Story = {
  args: {
    message: userMessage(
      '<system-reminder type="dynamic-agents-md" path="/workspace/orders/AGENTS.md">Never share a customer address.</system-reminder>',
    ),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('System reminder')).toBeVisible();
    await expect(canvas.queryByText(/<system-reminder/)).not.toBeInTheDocument();
  },
};

/** Under a reply: the model that wrote it, Read aloud, and the host's Branch from here. */
export const ReplyActions: Story = {
  args: {
    message: reply([text(ANSWER)], model),
    hasModelList: true,
    onReadAloud: fn(),
    onStopSpeaking: fn(),
    footer: <BranchFromMessageAction onBranch={onBranch} />,
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('openai/gpt-5.5')).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Read aloud' }));
    await expect(args.onReadAloud).toHaveBeenCalledWith(ANSWER);
    await userEvent.click(canvas.getByRole('button', { name: 'Branch from here' }));
    await expect(onBranch).toHaveBeenCalledOnce();
  },
};

export const ReadingAloud: Story = {
  args: { onReadAloud: fn(), onStopSpeaking: fn(), isSpeaking: true },
  play: async ({ canvasElement, args }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Stop' }));
    await expect(args.onStopSpeaking).toHaveBeenCalledOnce();
  },
};

/** The model's reasoning, open above the answer. */
export const Reasoning: Story = {
  args: {
    message: reply([
      {
        type: 'reasoning',
        reasoning: 'The order shipped today, so the parcel service has the date.',
        details: [{ type: 'text', text: 'The order shipped today, so the parcel service has the date.' }],
      },
      text(ANSWER),
    ]),
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText(/the parcel service has the date/)).toBeVisible();
  },
};

/** Three calls in a row fold into one line. */
export const FoldedSteps: Story = {
  args: { message: reply([readOrder, readPolicy, trackParcel, text(ANSWER)]) },
  play: async ({ canvasElement }) => {
    const steps = within(canvasElement).getByRole('group', { name: 'Tool group: 3 steps' });
    await expect(within(steps).getByText('3 OK')).toBeVisible();
    await userEvent.click(within(steps).getByRole('button'));
    await waitFor(() => expect(within(steps).getByRole('group', { name: 'track_parcel' })).toBeVisible());
  },
};

/** While the run is on them, the line names the running call. */
export const RunningSteps: Story = {
  args: {
    message: reply([
      readOrder,
      readPolicy,
      {
        type: 'tool-invocation',
        toolInvocation: { state: 'call', toolCallId: 'carriers', toolName: 'view', args: { path: 'docs/carriers.md' } },
      },
    ]),
  },
  parameters: { running: true },
  play: async ({ canvasElement }) => {
    const steps = within(canvasElement).getByRole('group', { name: 'Tool group: 3 steps' });
    await expect(within(steps).getByText('docs/carriers.md')).toBeVisible();
    await expect(within(steps).getByText('2/3')).toBeVisible();
  },
};

/** The run stopped before a call came back, so that call reads as incomplete rather than done. */
export const StoppedMidCall: Story = {
  args: RunningSteps.args,
  play: async ({ canvasElement }) => {
    const steps = within(canvasElement).getByRole('group', { name: 'Tool group: 3 steps' });
    await expect(within(steps).getByText('1 incomplete')).toBeVisible();
    await userEvent.click(within(steps).getByRole('button'));
    await waitFor(() => expect(within(steps).getByText('Incomplete')).toBeVisible());
  },
};

/** The run failed before the model wrote anything. */
export const FailedRun: Story = {
  args: { message: reply([text('The model provider is unavailable.')], { status: 'error' }) },
};

/** The run failed because the organization has no Mastra Gateway credits left, so the error offers to add some. */
export const OutOfGatewayCredits: Story = {
  args: {
    message: reply([text('Insufficient credits')], { status: 'error', errorKind: GATEWAY_CREDITS_ERROR }),
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Add credits' }));
    await expect(onAddCredits).toHaveBeenCalledOnce();
  },
};

/** The provider dropped the reply halfway: what it wrote stays, then the error. */
export const InterruptedReply: Story = {
  args: {
    message: reply([
      text('Order 4812 left the warehouse this'),
      { type: 'error', error: { name: 'APICallError', message: 'The connection to the model was lost.' } },
    ]),
  },
};

export const Warning: Story = {
  args: { message: reply([text('The run stopped at its limit of 20 steps.')], { status: 'warning' }) },
};

/** A processor blocked the reply. */
export const Blocked: Story = {
  args: {
    message: reply([text('The reply contained a customer address.')], {
      status: 'tripwire',
      tripwire: { processorId: 'pii-guard', retry: true, metadata: { category: 'address' } },
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Details' }));
    await expect(canvas.getByText('pii-guard')).toBeVisible();
    await expect(canvas.getByText('Allowed')).toBeVisible();
  },
};

/** An agent network's check on whether the task is done. It folds away under its badge. */
export const CompletionCheck: Story = {
  args: {
    message: reply([text('The customer asked for a refund too, which nobody has started.')], {
      completionResult: { passed: false },
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByText('Not Complete')).toBeVisible());
    await userEvent.click(canvas.getByRole('button', { name: 'Hide completion check' }));
    await expect(canvas.queryByText('Not Complete')).not.toBeInTheDocument();
    await userEvent.click(canvas.getByRole('button', { name: 'Show completion check' }));
    await waitFor(() => expect(canvas.getByText('Not Complete')).toBeVisible());
  },
};

/** A form the agent composed. Its button answers the chat, with what the person entered. */
export const GeneratedInterface: Story = {
  args: { message: reply([text('Where should the label go?'), ...returnForm]) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const email = await canvas.findByRole('textbox', { name: 'Email' });
    await userEvent.clear(email);
    await userEvent.type(email, 'grace@example.com');
    await userEvent.click(canvas.getByRole('button', { name: 'Request label' }));
    await expect(send).toHaveBeenCalledWith({
      message: 'Send me the return label',
      requestContext: { [JSON_RENDER_STATE]: { email: 'grace@example.com' } },
    });
  },
};

/** Only the thread's latest interface can answer; an earlier one is read-only. */
export const EarlierInterface: Story = {
  args: GeneratedInterface.args,
  parameters: { later: [reply(returnForm, undefined, 'later-reply')] },
  play: async ({ canvasElement }) => {
    await expect(await within(canvasElement).findByRole('button', { name: 'Request label' })).toBeDisabled();
  },
};

const branchedAt = '2026-12-15T10:00:00.000Z';

/** What Studio draws after a message the thread branched at: where this thread came from, and what forked from it. */
export const BranchMarkers: Story = {
  render: function BranchMarkersStory(args) {
    const link = useLinkComponent();
    const agentThreadLink = (agentId: string, threadId: string) => `/agents/${agentId}/chat/${threadId}`;
    return (
      <LinkComponentProvider {...link} paths={{ ...link.paths, agentThreadLink }}>
        <MessageRow {...args} />
        <BranchForkMarker
          agentId="support"
          marker={{
            kind: 'origin',
            targetThreadId: 'thread-1',
            targetTitle: 'Order 4812 delivery',
            timestamp: branchedAt,
          }}
        />
        <BranchForkMarker
          agentId="support"
          marker={{ kind: 'child', targetThreadId: 'thread-3', targetTitle: 'Refund instead', timestamp: branchedAt }}
        />
      </LinkComponentProvider>
    );
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Branched from Order 4812 delivery')).toBeVisible();
    await expect(canvas.getByRole('link', { name: 'View parent' })).toHaveAttribute(
      'href',
      '/agents/support/chat/thread-1',
    );
    await expect(canvas.getByText('Branch Refund instead forked here')).toBeVisible();
    await expect(canvas.getByRole('link', { name: 'View branch' })).toHaveAttribute(
      'href',
      '/agents/support/chat/thread-3',
    );
  },
};
