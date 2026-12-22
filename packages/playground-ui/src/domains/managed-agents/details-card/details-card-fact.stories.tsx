import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
import { DetailsCard } from './index';
import { Avatar } from '@/ds/components/Avatar';
import { Button } from '@/ds/components/Button';

const longName = 'X'.repeat(80);
const longUrl = `https://example.com/${'a'.repeat(300)}`;
const openProfile = fn();

const meta = {
  title: 'Managed Agents/Details Card/Fact',
  component: DetailsCard.Fact,
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: 'One line of a details card: a label, and its value on the right.',
      },
    },
  },
} satisfies Meta<typeof DetailsCard.Fact>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Long values are cut short, so the card keeps its width. */
export const LongValues: Story = {
  args: {
    label: 'Started by',
    value: longName,
    valueIcon: <Avatar name={longName} size="inline" />,
  },
  render: args => (
    <div className="p-2">
      <DetailsCard>
        <DetailsCard.Section label="This thread">
          <DetailsCard.Fact {...args} />
          <DetailsCard.Fact label="Source" value={longUrl} />
          <DetailsCard.Fact label="Status" value="Ready" />
          <DetailsCard.Fact label="Runs" value={0} />
          <DetailsCard.Fact label="Unassigned" value="" />
          <DetailsCard.Fact
            label="Profile"
            value={
              <Button variant="ghost" size="sm" onClick={openProfile}>
                Open profile
              </Button>
            }
          />
        </DetailsCard.Section>
      </DetailsCard>
    </div>
  ),
  play: async ({ canvasElement }) => {
    await canvasElement.ownerDocument.fonts.ready;
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);
    for (const label of ['Started by', 'Source', 'Status', 'Runs', 'Unassigned', 'Profile']) {
      const field = canvas.getByText(label, { exact: true });
      const row = field.closest('div');
      if (!row) throw new Error(`Missing fact row for ${label}`);
      await expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
      await expect(field.scrollWidth).toBeLessThanOrEqual(field.clientWidth);
    }
    for (const value of [longName, longUrl]) {
      const text = canvas.getByText(value, { exact: true });
      await expect(getComputedStyle(text).textOverflow).toBe('ellipsis');
      await expect(text.scrollWidth).toBeGreaterThan(text.clientWidth);
      await userEvent.hover(text);
      await expect(await body.findByRole('tooltip')).toHaveTextContent(value);
      await userEvent.unhover(text);
      await waitFor(() => expect(body.queryByRole('tooltip')).not.toBeInTheDocument());
      text.focus();
      await expect(await body.findByRole('tooltip')).toHaveTextContent(value);
      await userEvent.keyboard('{Escape}');
      await waitFor(() => expect(body.queryByRole('tooltip')).not.toBeInTheDocument());
      text.blur();
    }
    openProfile.mockClear();
    await userEvent.click(canvas.getByRole('button', { name: 'Open profile' }));
    await expect(openProfile).toHaveBeenCalledOnce();
  },
};
