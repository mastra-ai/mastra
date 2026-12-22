import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, fn, userEvent, within } from 'storybook/test';

import { ThreadsCard } from './index';
import type { ThreadFilterAgent, ThreadRecencyFilter, ThreadVisibilityFilter } from './index';
import { Button } from '@/ds/components/Button';
import { SearchInput } from '@/ds/components/SearchInput';
import { PanelEdgeIcon } from '@/lib/resize/panel-edge-icon';

const kit: ThreadFilterAgent = { id: 'kit', name: 'Kit' };
const triage: ThreadFilterAgent = { id: 'triage', name: 'Triage' };
const agents = [kit, triage];
const onHide = fn();

function Search() {
  const [query, setQuery] = useState('');
  const [agentIds, setAgentIds] = useState<string[]>([]);
  const [visibility, setVisibility] = useState<ThreadVisibilityFilter>('all');
  const [recency, setRecency] = useState<ThreadRecencyFilter>('any');
  return (
    <SearchInput
      size="sm"
      label="Search threads"
      placeholder="Search threads"
      value={query}
      onValueChange={setQuery}
      action={
        <ThreadsCard.FilterMenu
          agents={agents}
          agentIds={agentIds}
          onAgentIdsChange={setAgentIds}
          visibility={visibility}
          onVisibilityChange={setVisibility}
          recency={recency}
          onRecencyChange={setRecency}
        />
      }
    />
  );
}

const meta = {
  title: 'Domains/Managed Agents/Threads Card',
  component: ThreadsCard,
  args: {
    action: (
      <Button variant="ghost" size="icon-sm" aria-label="Hide threads" tooltip="Hide threads" onClick={onHide}>
        <PanelEdgeIcon side="left" />
      </Button>
    ),
    search: <Search />,
    children: (
      <ThreadsCard.List>
        <ThreadsCard.Row
          href="#deals"
          title="Which deals close this week?"
          updated="4m"
          agents={[kit]}
          current
          private
        />
        <ThreadsCard.Row href="#desk" title="Deal desk" updated="12m" agents={[kit, triage]} />
        <ThreadsCard.Row href="#acme" title="Pricing question from Acme" updated="1h" agents={[kit]} origin="slack" />
        <ThreadsCard.Row href="#digest" title="Monday pipeline digest" updated="3h" agents={[kit]} origin="schedule" />
        <ThreadsCard.Row
          href="#globex"
          title="Summarize the Globex renewal"
          updated="Tue"
          agents={[triage]}
          owner={{ name: 'Priya Shah' }}
        />
      </ThreadsCard.List>
    ),
  },
  decorators: [
    Story => (
      <div className="flex h-96 w-65 flex-col rounded-card border border-border bg-surface-panel">
        <Story />
      </div>
    ),
  ],
  argTypes: { action: { control: false }, search: { control: false }, children: { control: false } },
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          "An agent's threads beside its chat. Each row says which agents took part and when it last changed, and marks threads that are private, shared by a teammate, or started from Slack or a schedule.",
      },
    },
  },
} satisfies Meta<typeof ThreadsCard>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Every mark a row can carry. */
export const Threads: Story = {
  play: async ({ canvasElement }) => {
    const threads = within(within(canvasElement).getByRole('navigation', { name: 'Threads' }));
    for (const name of ['Private', 'Kit, Triage', 'From Slack', 'Scheduled run', 'Shared by Priya Shah']) {
      await expect(threads.getByRole('img', { name })).toBeVisible();
    }
  },
};

export const FilterMenuOpen: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: /^Filter threads/ }));
    const body = within(canvasElement.ownerDocument.body);
    await expect(await body.findByRole('menuitemcheckbox', { name: 'Triage' })).toBeInTheDocument();
  },
};
