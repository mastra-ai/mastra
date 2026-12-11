import type { MastraDBMessage, MastraMessagePart } from '@mastra/core/agent/message-list';
import { MastraReactProvider } from '@mastra/react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { MemoryRouter } from 'react-router';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import { AgentChatFeaturesProvider } from '@/domains/agents/chat/features';
import type { AgentChatFeatures, ToolActivityOptions } from '@/domains/agents/chat/features';
import { ChatRunningContext } from '@/domains/chat/context/chat-context';
import { ToolCallProvider } from '@/domains/chat/context/tool-call-context';
import type { ToolApprovalOptions } from '@/domains/chat/context/tool-call-context';
import { MessageRow } from '@/domains/chat/messages/message-row';
import { ActivityAppearanceProvider } from '@/ds/components/ai/activity';
import { Message } from '@/ds/components/Message';
import { Txt } from '@/ds/components/Txt';

const INTEGRATIONS = new Map([
  ['slack', 'Slack'],
  ['linear', 'Linear'],
]);

const toolSource = (toolName: string) => INTEGRATIONS.get(toolName.split('_')[0] ?? '');

type CallState = 'running' | 'done' | 'failed';

type ToolArgs = { [key: string]: string };

function call(toolCallId: string, toolName: string, args: ToolArgs, state: CallState): MastraMessagePart {
  if (state === 'running') {
    return { type: 'tool-invocation', toolInvocation: { state: 'call', toolCallId, toolName, args } };
  }
  if (state === 'failed') {
    const errorText = 'Linear returned 403: missing scope issues:write';
    return {
      type: 'tool-invocation',
      toolInvocation: { state: 'output-error', toolCallId, toolName, args, errorText },
    };
  }
  return {
    type: 'tool-invocation',
    toolInvocation: { state: 'result', toolCallId, toolName, args, result: { ok: true } },
  };
}

const scopes: MastraMessagePart = {
  type: 'data-signal',
  data: {
    id: 'scopes',
    type: 'state',
    tagName: 'knowledge-scopes',
    contents: 'Your session has access to:\n- org:org_01 (viewer)\n- thread:t_01 (owner)',
    metadata: { state: { id: 'knowledge-scopes', mode: 'snapshot' } },
  },
};

interface Step {
  id: string;
  toolName: string;
  args: ToolArgs;
  fails?: boolean;
}

const steps: Step[] = [
  { id: 'read', toolName: 'view', args: { path: 'src/billing/refunds.ts' } },
  { id: 'read-policy', toolName: 'view', args: { path: 'docs/refund-policy.md' } },
  { id: 'search', toolName: 'search_content', args: { pattern: 'refundWindowDays' } },
  { id: 'test', toolName: 'execute_command', args: { command: 'pnpm test billing' } },
  { id: 'slack', toolName: 'slack_send_message', args: { channel: '#billing', text: 'Refund window is 30 days' } },
  { id: 'linear', toolName: 'linear_create_issue', args: { title: 'Document refund window' }, fails: true },
  { id: 'code', toolName: 'execute_typescript', args: { code: 'summarize(results)' } },
];

const ANSWER =
  'The refund window is 30 days. I posted it in #billing; filing the Linear issue failed on a missing scope.';

interface Frame {
  name: string;
  running: boolean;
  parts: MastraMessagePart[];
  /** The call waiting on the person's approval. */
  awaiting?: string;
}

/** One frame per step: earlier calls settled, the current one running, then the answer streaming in. */
function frames(): Frame[] {
  const callsUpTo = (index: number, current: CallState) =>
    steps.slice(0, index + 1).map((step, i) => {
      const settled = step.fails ? 'failed' : 'done';
      return call(step.id, step.toolName, step.args, i < index ? settled : current);
    });
  const allDone = callsUpTo(steps.length - 1, 'done');
  const text = (length: number, streaming: boolean): MastraMessagePart => ({
    type: 'text',
    text: ANSWER.slice(0, length),
    ...(streaming && { state: 'streaming' as const }),
  });
  const linear = steps.findIndex(step => step.id === 'linear');
  return [
    { name: 'context loaded, no call yet', running: true, parts: [scopes] },
    ...steps.flatMap((step, index) => {
      const running = {
        name: `${step.toolName} running`,
        running: true,
        parts: [scopes, ...callsUpTo(index, 'running')],
      };
      if (index !== linear) return [running];
      return [{ ...running, name: `${step.toolName} waiting on approval`, awaiting: step.id }, running];
    }),
    { name: 'answer streaming', running: true, parts: [scopes, ...allDone, text(48, true)] },
    { name: 'answer streaming, more', running: true, parts: [scopes, ...allDone, text(90, true)] },
    { name: 'done', running: false, parts: [scopes, ...allDone, text(ANSWER.length, false)] },
  ];
}

const FRAMES = frames();

const reply = (parts: MastraMessagePart[], awaiting?: string): MastraDBMessage => ({
  id: 'reply',
  role: 'assistant',
  createdAt: new Date('2026-12-10T10:00:00.000Z'),
  threadId: 'thread-1',
  resourceId: 'user-1',
  content: {
    format: 2,
    parts,
    metadata: {
      runId: 'run-1',
      ...(awaiting && {
        requireApprovalMetadata: {
          [awaiting]: {
            toolCallId: awaiting,
            toolName: 'linear_create_issue',
            args: { title: 'Document refund window' },
          },
        },
      }),
    },
  },
});

const APPROVAL: ToolApprovalOptions = {
  variant: 'card',
  describe: () => 'Linear, as justin@example.com',
  alwaysAllow: { canAlwaysAllow: () => true, alwaysAllow: async () => {} },
};

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const noop = () => {};

const START_AT = {
  start: 0,
  approval: FRAMES.findIndex(frame => frame.awaiting),
  done: FRAMES.length - 1,
} as const;

interface ToolActivityReplayProps {
  /** Where context signals such as knowledge scopes draw. */
  contextSignals: NonNullable<AgentChatFeatures['contextSignals']>;
  /** Folds runs of calls into one line. */
  collapses: boolean;
  /** How many calls in a row fold. */
  collapseFrom: number;
  /** What the folded line says. */
  summary: NonNullable<ToolActivityOptions['summary']>;
  /** Names Slack and Linear from their tool names, as Platform does from its integration catalog. */
  namesIntegrations: boolean;
  /** How the activity lines read: on a hover surface, or as text beside the reply. */
  appearance: NonNullable<AgentChatFeatures['activityAppearance']>;
  /** Plays the run on its own, holding on the approval until it is answered. */
  autoplay: boolean;
  /** The frame the run opens on. */
  startAt: keyof typeof START_AT;
}

/**
 * Replays a scripted run of one reply: knowledge scopes, seven calls (Linear waits on approval, then fails), then the
 * answer streaming in. ← → step, Space plays or pauses, T switches the theme.
 */
function ToolActivityReplay({
  contextSignals,
  collapses,
  collapseFrom,
  summary,
  namesIntegrations,
  appearance,
  autoplay,
  startAt,
}: ToolActivityReplayProps) {
  const [index, setIndex] = useState<number>(START_AT[startAt]);
  const [playing, setPlaying] = useState(autoplay);
  const frame = FRAMES[index];

  useEffect(() => {
    // Like the agent, the run waits on an approval until the person answers it.
    if (!playing || frame?.awaiting) return;
    const last = index === FRAMES.length - 1;
    const timer = setTimeout(() => setIndex(last ? 0 : index + 1), last ? 3000 : 1400);
    return () => clearTimeout(timer);
  }, [index, playing, frame]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest('input, textarea, button, a, [role="button"], [role="listbox"], [role="menu"]')
      )
        return;
      const step = (by: number) => setIndex(current => (current + by + FRAMES.length) % FRAMES.length);
      if (event.key === 'ArrowRight') step(1);
      else if (event.key === 'ArrowLeft') step(-1);
      else if (event.key === ' ') setPlaying(value => !value);
      else if (event.key.toLowerCase() === 't') {
        const root = document.documentElement;
        const dark = root.classList.contains('dark');
        root.classList.remove('light', 'dark');
        root.classList.add(dark ? 'light' : 'dark');
      } else return;
      event.preventDefault();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  // Any answer moves the scripted run on; the fixture carries on as if the call was approved.
  const answer = () => setIndex(current => Math.min(current + 1, FRAMES.length - 1));

  if (!frame) return null;
  const features: AgentChatFeatures = {
    contextSignals,
    activityAppearance: appearance,
    toolActivity: { collapses, collapseFrom, summary, toolSource: namesIntegrations ? toolSource : undefined },
  };
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      <Txt variant="caption" tone="muted" data-testid="run-frame">
        {index + 1} of {FRAMES.length}, {frame.name}
        {playing ? '' : ' (paused)'}
        {frame.awaiting ? ', waiting for your answer' : ''}. ← → step, Space play/pause, T theme.
      </Txt>
      <Message from="user">Check our refund window, tell #billing and file a Linear issue to document it.</Message>
      <AgentChatFeaturesProvider value={features}>
        <ActivityAppearanceProvider value={appearance}>
          <ToolCallProvider
            approveToolcall={answer}
            declineToolcall={answer}
            approveToolcallGenerate={noop}
            declineToolcallGenerate={noop}
            approveNetworkToolcall={noop}
            declineNetworkToolcall={noop}
            isRunning={false}
            toolCallApprovals={{}}
            networkToolCallApprovals={{}}
            approvalOptions={APPROVAL}
          >
            <ChatRunningContext.Provider
              value={{ isRunning: frame.running, activeRunId: 'run-1', cancelRun: noop, canSendWhileStreaming: false }}
            >
              <MessageRow message={reply(frame.parts, frame.awaiting)} />
            </ChatRunningContext.Provider>
          </ToolCallProvider>
        </ActivityAppearanceProvider>
      </AgentChatFeaturesProvider>
    </div>
  );
}

const meta = {
  title: 'Managed Agents/Tool activity',
  component: ToolActivityReplay,
  parameters: {
    layout: 'padded',
    docs: {
      // Each story in its own frame: their arrow keys and autoplay would otherwise drive one another.
      story: { inline: false, height: '420px' },
      description: {
        component:
          "How a reply draws its tool calls and context signals, set per chat through `AgentChatFeatures`. Every option is independent and defaults to what Studio and Factory draw today: signals on their own rows, runs of 3 or more calls folding into \"3 steps\". The managed-agents chat sets `contextSignals: 'with-tools'` and `toolActivity: { collapseFrom: 2, summary: 'words', toolSource }`, so knowledge scopes fold in with the calls and the line says what the running call is doing, then what they all did. Approval prompts and questions never fold: they end the run before them.",
      },
    },
  },
  args: {
    contextSignals: 'with-tools',
    collapses: true,
    collapseFrom: 2,
    summary: 'words',
    namesIntegrations: true,
    appearance: 'inline',
    autoplay: false,
    startAt: 'start',
  },
  argTypes: {
    contextSignals: { control: 'inline-radio', options: ['own-row', 'with-tools'] },
    collapses: { control: 'boolean' },
    collapseFrom: { control: { type: 'number', min: 2, max: 8, step: 1 } },
    summary: { control: 'inline-radio', options: ['count', 'words'] },
    namesIntegrations: { control: 'boolean' },
    appearance: { control: 'inline-radio', options: ['row', 'inline'] },
    autoplay: { control: 'boolean' },
    startAt: { control: 'inline-radio', options: Object.keys(START_AT) },
  },
  decorators: [
    Story => (
      <MastraReactProvider baseUrl="http://localhost:4111">
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <Story />
          </MemoryRouter>
        </QueryClientProvider>
      </MastraReactProvider>
    ),
  ],
} satisfies Meta<typeof ToolActivityReplay>;

export default meta;
type Story = StoryObj<typeof meta>;

const frameLabel = (canvasElement: HTMLElement) => within(canvasElement).getByTestId('run-frame');

/** The managed-agents chat, playing on its own. */
export const ManagedAgents: Story = {
  args: { autoplay: true },
  parameters: {
    docs: {
      description: {
        story:
          'Steps fold from the second one. The line names the running call ("Reading docs/refund-policy.md", "Using Slack"); between calls it keeps the latest one, so a new file rolls in under the same verb. Once the answer starts, it says what they all did. The run holds on the Linear approval until you answer it.',
      },
    },
  },
};

/** Step through the same run with ← →, one change at a time. */
export const StepThrough: Story = {};

/** The copy of the words a line rolls out, while it leaves. */
function leavingWords(line: HTMLElement) {
  const leaving = Array.from(line.querySelectorAll<HTMLElement>('[aria-hidden="true"]')).find(
    element => getComputedStyle(element).position === 'absolute',
  );
  if (!leaving) throw new Error('The line is not rolling');
  return leaving;
}

/** What masks the given words inside their line, and the line's own clip. */
function masksWithin(words: HTMLElement) {
  const masks: HTMLElement[] = [];
  let element = words.parentElement;
  while (element && getComputedStyle(element).overflowY !== 'hidden') {
    if (getComputedStyle(element).maskImage !== 'none') masks.push(element);
    element = element.parentElement;
  }
  if (!element) throw new Error('The line does not clip what it says');
  return { masks, clip: element };
}

/** A new verb rolls the whole line: the words leaving it keep the line's one sweep, whole up to the line's edge. */
export const RollingLine: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    // The second call folds the run into one line after a beat.
    const folds = { timeout: 3000 };
    await userEvent.keyboard('{ArrowRight}{ArrowRight}');
    await canvas.findByRole('group', { name: /^Reading docs\/refund-policy\.md/ }, folds);
    await userEvent.keyboard('{ArrowRight}');
    const line = await canvas.findByRole('group', { name: /^Searching refundWindowDays/ }, folds);
    // With reduced motion the words change in place: nothing rolls out, and nothing sweeps.
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const { masks, clip } = masksWithin(await waitFor(() => leavingWords(line)));

    // One sweep for the whole line, the words rolling out of it included.
    await expect(masks).toHaveLength(1);
    // A mask clips what it covers: the sweep reaches the line's own edges, so leaving words stay whole up to them.
    const sweep = masks[0]?.getBoundingClientRect();
    const edges = clip.getBoundingClientRect();
    await expect(sweep?.top).toBeLessThanOrEqual(edges.top);
    await expect(sweep?.bottom).toBeGreaterThanOrEqual(edges.bottom);
  },
};

/** What Studio and Factory draw: every option left at its default. */
export const StudioDefaults: Story = {
  args: {
    contextSignals: 'own-row',
    collapseFrom: 3,
    summary: 'count',
    namesIntegrations: false,
    appearance: 'row',
    startAt: 'done',
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole('group', { name: 'Tool group: 7 steps' })).toBeVisible();
    await expect(canvas.getByText('knowledge-scopes')).toBeVisible();
  },
};

/** `collapses: false`: every call keeps its own row. */
export const NoCollapse: Story = {
  args: { collapses: false, startAt: 'done' },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText(/^The refund window is 30 days/);
    await expect(canvas.queryByRole('group', { name: /^Tool group:/ })).toBeNull();
    await expect(canvas.getAllByTestId('tool-badge')).toHaveLength(7);
  },
};

/** `summary: 'count'`: the folded line counts its calls, from two; knowledge scopes fold in without counting. */
export const CountSummary: Story = {
  args: { summary: 'count', startAt: 'done' },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole('group', { name: 'Tool group: 7 steps' })).toBeVisible();
  },
};

/** The run waits on the Linear approval; answering it moves the run on. */
export const WaitingOnApproval: Story = {
  args: { startAt: 'approval' },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const approve = await canvas.findByRole('button', { name: 'Approve linear_create_issue' });
    await expect(frameLabel(canvasElement)).toHaveTextContent('waiting for your answer');
    await userEvent.click(approve);
    await waitFor(() => expect(frameLabel(canvasElement)).toHaveTextContent('linear_create_issue running'));
  },
};

/** The finished reply: one line for the calls, opening onto their rows, then the answer with one copy. */
export const Done: Story = {
  args: { startAt: 'done' },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const line = await canvas.findByRole('group', { name: 'Read files, searched code, ran a command, and 3 more' });
    await expect(within(line).getByText('1 failed')).toBeVisible();
    await userEvent.click(within(line).getAllByRole('button')[0] ?? line);
    await expect(within(line).getByRole('group', { name: 'Signal: knowledge-scopes' })).toBeVisible();
    await expect(canvas.getAllByRole('button', { name: 'Copy message' })).toHaveLength(1);
  },
};
