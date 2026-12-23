import type { Meta, StoryObj } from '@storybook/react-vite';
import { Card, CardContent, CardInset } from '../Card';
import { Sparkline } from '../Sparkline';
import { Stat } from './stat';

const meta: Meta<typeof Stat> = {
  title: 'Design System/Elements/Stat',
  component: Stat,
  parameters: {
    layout: 'centered',
  },
};

export default meta;
type Story = StoryObj<typeof Stat>;

export const Default: Story = {
  render: () => (
    <Stat>
      <Stat.Label>Success rate</Stat.Label>
      <Stat.Value>98.2%</Stat.Value>
      <Stat.Caption>Up 1.4% this month</Stat.Caption>
    </Stat>
  ),
};

/** Side by side in a card, each reading gets the nested tile of `CardInset`. */
export const Tiles: Story = {
  render: () => (
    <Card className="w-96">
      <CardContent>
        <div className="grid grid-cols-2 gap-3">
          <CardInset>
            <Stat>
              <Stat.Label>Next deploy</Stat.Label>
              <Stat.Value>Dec 5</Stat.Value>
              <Stat.Caption>Scheduled, production</Stat.Caption>
            </Stat>
          </CardInset>
          <CardInset>
            <Stat>
              <Stat.Label>Success rate</Stat.Label>
              <Stat.Value>98.2%</Stat.Value>
              <Stat.Caption>Up 1.4% this month</Stat.Caption>
            </Stat>
          </CardInset>
        </div>
      </CardContent>
    </Card>
  ),
};

/** A reading beside its trend. */
export const WithTrend: Story = {
  render: () => (
    <div className="flex w-80 items-center justify-between gap-4">
      <Stat>
        <Stat.Label>Tokens</Stat.Label>
        <Stat.Value>12.4M</Stat.Value>
      </Stat>
      <Sparkline values={[4, 5, 4.5, 6, 7, 6.5, 8, 9, 8.5, 10]} color="var(--chart-green)" />
    </div>
  ),
};
