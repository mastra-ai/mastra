import type { Meta, StoryObj } from '@storybook/react-vite';
import { TokenBudget } from './token-budget';
import { TokenBudgetDetail } from './token-budget-detail';
import { IconBrain } from '@/ds/icons/central/IconBrain';
import { IconChatBubbles } from '@/ds/icons/central/IconChatBubbles';

const meta: Meta<typeof TokenBudget> = {
  title: 'Design System/DataDisplay/TokenBudget',
  component: TokenBudget,
  parameters: { layout: 'centered' },
  args: {
    label: 'Message window',
    tokens: 14_900,
    threshold: 30_000,
    tone: 'messages',
    working: false,
  },
  argTypes: {
    tone: { control: 'inline-radio', options: ['messages', 'memory', 'warning'] },
  },
};

export default meta;
type Story = StoryObj<typeof TokenBudget>;

export const Default: Story = {};

/** Budgets side by side: one filling, one nearly full, one being worked on. */
export const Budgets: Story = {
  render: () => (
    <div className="flex items-center gap-4 rounded-xl border border-border bg-background p-4">
      <TokenBudget label="Messages" tokens={5_200} threshold={8_000} tone="messages" />
      <TokenBudget label="Observations" tokens={7_200} threshold={8_000} tone="warning" />
      <TokenBudget label="Memory" tokens={1_200} threshold={8_000} tone="memory" working />
    </div>
  ),
};

/** What the popover behind a budget shows, laid out on its own. */
export const Details: Story = {
  render: () => (
    <div className="grid w-112 gap-4 rounded-xl border border-border bg-background p-4">
      <TokenBudgetDetail
        icon={<IconChatBubbles />}
        label="Messages"
        tokens={5_200}
        threshold={8_000}
        description="Read into memory once full"
      />
      <TokenBudgetDetail
        icon={<IconBrain />}
        label="Observations"
        tokens={1_900}
        threshold={8_000}
        tone="memory"
        description="Consolidated into a reflection once full"
      />
    </div>
  ),
};
