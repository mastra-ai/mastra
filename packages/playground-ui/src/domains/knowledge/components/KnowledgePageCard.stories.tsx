import type { Meta, StoryObj } from '@storybook/react-vite';
import { KnowledgePageCard } from './KnowledgePageCard';

const meta: Meta<typeof KnowledgePageCard> = {
  title: 'Domains/Knowledge/PageCard',
  component: KnowledgePageCard,
  parameters: { layout: 'centered' },
  decorators: [
    Story => (
      <div className="flex w-72 max-w-full flex-col rounded-lg bg-card px-3 py-1.5 shadow-overlay">
        <Story />
      </div>
    ),
  ],
};

export default meta;
type Story = StoryObj<typeof KnowledgePageCard>;

export const RefundPolicy: Story = {
  args: {
    name: 'Refund policy',
    kind: 'Page',
    path: 'Acme › Policies',
    childCount: '3',
    links: { in: 4, out: 1 },
  },
};

export const Scope: Story = { args: { name: 'Linear', kind: 'Scope', childCount: '2' } };

export const LongPath: Story = {
  args: {
    ...RefundPolicy.args,
    name: 'Customer support subscription refund policy for international enterprise plans',
    path: 'Acme › Customer support › Policies › Subscriptions › International › Enterprise and small business',
  },
};
