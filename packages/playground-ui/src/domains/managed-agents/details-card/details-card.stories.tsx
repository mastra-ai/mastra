import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';

import { DetailsCard } from './index';

const onEdit = fn();

const meta = {
  title: 'Domains/Managed Agents/Details Card',
  component: DetailsCard,
  args: {
    onClose: fn(),
    children: (
      <>
        <DetailsCard.Section label="Variables" onEdit={onEdit}>
          <DetailsCard.Chips
            items={['company', 'region', 'currency', 'quarter', 'account owner', 'close date']}
            label="more variables"
          />
        </DetailsCard.Section>
        <DetailsCard.Section label="This thread">
          <DetailsCard.Fact label="Started by" value="Dana Ruiz" />
          <DetailsCard.Fact label="Visibility" value="Private" />
        </DetailsCard.Section>
      </>
    ),
  },
  argTypes: { children: { control: false } },
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component: "What a managed agent's chat runs on, in the card to its right. On a phone it opens as a drawer.",
      },
    },
  },
} satisfies Meta<typeof DetailsCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Sections: Story = {
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Edit variables' }));
    await expect(onEdit).toHaveBeenCalledOnce();
    await userEvent.click(canvas.getByRole('button', { name: 'Hide details' }));
    await expect(args.onClose).toHaveBeenCalledOnce();
  },
};

/** Past four, the rest of a list folds into a count that names them on hover and focus. */
export const FoldedList: Story = {
  play: async ({ canvasElement }) => {
    const rest = within(canvasElement).getByRole('button', { name: '2 more variables: account owner, close date' });
    await userEvent.hover(rest);
    const body = within(canvasElement.ownerDocument.body);
    await expect(await body.findByText('close date')).toBeInTheDocument();
  },
};

export const Loading: Story = {
  args: { isLoading: true, children: undefined },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('complementary', { name: 'Details' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
  },
};
