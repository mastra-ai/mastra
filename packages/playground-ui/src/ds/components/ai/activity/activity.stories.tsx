import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, userEvent, within } from 'storybook/test';
import {
  Activity,
  ActivityContent,
  ActivityDetail,
  ActivityDisclosure,
  ActivityHeader,
  ActivityIcon,
  ActivityItem,
  ActivityLabel,
  ActivityTrailing,
  ActivityTrigger,
} from './activity';
import { Badge } from '@/ds/components/Badge';
import { Txt } from '@/ds/components/Txt';
import { IconBell2 } from '@/ds/icons/central/IconBell2';
import { IconBrain } from '@/ds/icons/central/IconBrain';
import { IconConsole } from '@/ds/icons/central/IconConsole';
import { IconFileText } from '@/ds/icons/central/IconFileText';
import { IconLayersTwo } from '@/ds/icons/central/IconLayersTwo';
import { IconSparklesTwo } from '@/ds/icons/central/IconSparklesTwo';

const Code = ({ children }: { children: string }) => (
  <pre className="m-0 max-h-60 overflow-auto rounded-md bg-sidebar px-3 py-2 font-mono text-caption whitespace-pre-wrap text-muted-foreground">
    {children}
  </pre>
);

const meta = {
  title: 'AI/Activity',
  component: ActivityItem,
  args: {
    icon: <IconFileText aria-hidden />,
    label: 'Read file',
    detail: 'src/agent.ts',
    'aria-label': 'Tool: read file',
    children: <Code>{`export const agent = new Agent({\n  name: 'Support agent',\n});`}</Code>,
  },
  argTypes: {
    status: { control: 'inline-radio', options: ['idle', 'running', 'error'] },
    icon: { control: false },
    children: { control: false },
  },
  decorators: [
    Story => (
      <div className="w-full max-w-3xl p-4">
        <Story />
      </div>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'One line for everything the agent does: tool calls, reasoning, signals, notifications, skills, and plain "working" rows. `ActivityItem` is the everyday shape — icon, label, detail, badges, and an optional body. A body folds behind a chevron; without one the line stands alone and looks the same. `status="running"` shimmers the line, `status="error"` marks it failed.\n\nThe compound parts (`Activity`, `ActivityTrigger`, `ActivityHeadline`, `ActivityContent`, …) build custom lines, such as a tool row with a timestamp ahead of the icon.',
      },
    },
  },
} satisfies Meta<typeof ActivityItem>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Folded: Story = {};

export const Expanded: Story = { args: { defaultOpen: true } };

/** Between two paragraphs of a reply. */
export const Inline: Story = {
  args: { defaultOpen: true },
  decorators: [
    Story => (
      <div className="flex flex-col gap-2 text-body-sm text-foreground">
        <p>Here is what changed in the agent config.</p>
        <Story />
        <p>The support agent now reads its name from the config.</p>
      </div>
    ),
  ],
};

/** Nothing to open, so no chevron. */
export const WithoutBody: Story = {
  args: {
    icon: <IconSparklesTwo aria-hidden />,
    label: 'Thinking',
    detail: undefined,
    status: 'running',
    children: undefined,
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByRole('button')).not.toBeInTheDocument();
  },
};

export const Running: Story = {
  args: { icon: <IconConsole aria-hidden />, label: 'Running command', detail: 'pnpm test', status: 'running' },
};

/** The line is marked as failed, and its body says why. */
export const Failed: Story = {
  args: {
    label: 'Write file',
    detail: 'src/config.ts',
    status: 'error',
    defaultOpen: true,
    children: <Code>Permission denied: src/config.ts</Code>,
  },
};

/** Opens and closes from the keyboard. */
export const KeyboardDisclosure: Story = {
  play: async ({ canvasElement }) => {
    const trigger = within(canvasElement).getByRole('button');
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await userEvent.keyboard(' ');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(trigger).toHaveFocus();
  },
};

export const EveryKind: Story = {
  parameters: {
    docs: {
      description: {
        story:
          'The same line for every kind of event, in the order a run produces them. Only rows with a body carry a chevron; a notification shows its priority as a badge.',
      },
    },
  },
  render: () => (
    <div className="flex flex-col gap-1">
      <ActivityItem icon={<IconBrain aria-hidden />} label="Reasoning" aria-label="Reasoning">
        <Code>The user wants the config read before any change.</Code>
      </ActivityItem>
      <ActivityItem
        icon={<IconFileText aria-hidden />}
        label="Read file"
        detail="src/config.ts"
        aria-label="Tool: view"
      >
        <Code>{'export const config = {};'}</Code>
      </ActivityItem>
      <ActivityItem
        icon={<IconLayersTwo tone="purple" aria-hidden />}
        label="factory-phase"
        badges={<Badge size="xs">delta</Badge>}
        detail="Stage: building → review"
        aria-label="Signal: factory-phase"
      />
      <ActivityItem
        icon={<IconBell2 tone="warning" aria-hidden />}
        label="github / issue-opened"
        badges={
          <Badge size="xs" variant="orange">
            high
          </Badge>
        }
        detail="Opening a workflow shows a blank page."
        aria-label="Notification: github / issue-opened"
      />
      <ActivityItem icon={<IconSparklesTwo aria-hidden />} label="Thinking" status="running" aria-label="Thinking" />
    </div>
  ),
};

function ControlledExample() {
  const [open, setOpen] = useState(false);

  return (
    <Activity open={open} onOpenChange={setOpen} aria-label="Custom result">
      <ActivityTrigger>
        <ActivityHeader>
          <ActivityIcon>◆</ActivityIcon>
          <ActivityLabel>Custom result</ActivityLabel>
          <ActivityDetail>{open ? 'Expanded' : 'Collapsed'}</ActivityDetail>
          <ActivityDisclosure />
        </ActivityHeader>
      </ActivityTrigger>
      <ActivityContent>
        <div className="rounded-md border border-border bg-sidebar p-3 text-body-sm">
          Arbitrary consumer-rendered content
        </div>
      </ActivityContent>
    </Activity>
  );
}

/** Built from the parts, with the app holding whether it is open. */
export const ComposedAndControlled: Story = {
  render: () => <ControlledExample />,
};

const longToolName = 'mastra_workspace_integrations_github_pull_requests_list_review_comments';
const longPath = 'packages/playground-ui/src/ds/components/ai/activity/presets/signal-activity.tsx';

function fitsIn(element: Element, container: Element) {
  const box = element.getBoundingClientRect();
  const bounds = container.getBoundingClientRect();
  return box.left >= bounds.left - 0.5 && box.right <= bounds.right + 0.5;
}

function isCut(element: HTMLElement) {
  return element.scrollWidth > element.clientWidth;
}

export const NarrowLines: Story = {
  parameters: {
    docs: {
      description: {
        story:
          'At 20rem the detail gives up its room first. Only then is a long label cut, so the status, duration and chevron after it stay in view.',
      },
    },
  },
  render: () => (
    <div data-testid="narrow" className="flex w-80 max-w-full flex-col gap-3">
      <ActivityItem
        icon={<IconFileText aria-hidden />}
        label="Read file"
        detail={longPath}
        aria-label="Tool: read file"
      >
        <Code>{`export function SignalActivity() {}`}</Code>
      </ActivityItem>
      <Activity status="running" aria-label="Tool: long name">
        <ActivityTrigger>
          <ActivityHeader>
            <ActivityIcon>
              <IconConsole aria-hidden />
            </ActivityIcon>
            <ActivityLabel>{longToolName}</ActivityLabel>
            <ActivityDetail>[owner, repo]</ActivityDetail>
            <ActivityTrailing gap="text">
              <Txt as="span" variant="meta" tone="muted">
                Running
              </Txt>
              <Txt as="span" variant="meta" tone="muted" font="mono" numeric>
                1.2s
              </Txt>
            </ActivityTrailing>
            <ActivityDisclosure />
          </ActivityHeader>
        </ActivityTrigger>
        <ActivityContent>
          <Code>{`{ "owner": "mastra-ai", "repo": "mastra" }`}</Code>
        </ActivityContent>
      </Activity>
      <ActivityItem
        icon={<IconBell2 aria-hidden />}
        label={'long-service-name-'.repeat(8)}
        detail="Deployment finished."
        prominent
        aria-label="Notification: long service"
      />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const narrow = canvas.getByTestId('narrow');

    const read = within(canvas.getByRole('group', { name: 'Tool: read file' }));
    await expect(isCut(read.getByText('Read file'))).toBe(false);
    await expect(isCut(read.getByText(longPath))).toBe(true);

    const long = within(canvas.getByRole('group', { name: 'Tool: long name' }));
    await expect(isCut(long.getByText(longToolName))).toBe(true);
    await expect(fitsIn(long.getByText('1.2s'), narrow)).toBe(true);
    await expect(fitsIn(long.getByRole('button'), narrow)).toBe(true);

    const service = within(canvas.getByRole('group', { name: 'Notification: long service' }));
    const message = service.getByText('Deployment finished.');
    await expect(message.getBoundingClientRect().width).toBeGreaterThanOrEqual(90);
    await expect(fitsIn(message, narrow)).toBe(true);
  },
};
