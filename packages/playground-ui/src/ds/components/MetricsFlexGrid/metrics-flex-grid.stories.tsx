import type { Meta, StoryObj } from '@storybook/react-vite';
import { Card, CardContent } from '../Card';
import { MetricsFlexGrid } from './metrics-flex-grid';

const meta: Meta<typeof MetricsFlexGrid> = {
  title: 'Metrics/MetricsFlexGrid',
  component: MetricsFlexGrid,
  parameters: {
    layout: 'padded',
  },
};

export default meta;
type Story = StoryObj<typeof MetricsFlexGrid>;

function DemoCard({ label }: { label: string }) {
  return (
    <Card className="min-w-60">
      <CardContent>
        <p className="text-muted-foreground">{label}</p>
      </CardContent>
    </Card>
  );
}

export const Default: Story = {
  render: () => (
    <MetricsFlexGrid>
      <DemoCard label="Card 1" />
      <DemoCard label="Card 2" />
      <DemoCard label="Card 3" />
      <DemoCard label="Card 4" />
    </MetricsFlexGrid>
  ),
};

export const TwoItems: Story = {
  render: () => (
    <MetricsFlexGrid>
      <DemoCard label="Card 1" />
      <DemoCard label="Card 2" />
    </MetricsFlexGrid>
  ),
};
