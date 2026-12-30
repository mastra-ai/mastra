import type { Meta, StoryObj } from '@storybook/react-vite';
import { Button } from '../Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../Card';
import { Column, Columns } from './index';
import { IconSettingsSliderHor } from '@/ds/icons/central/IconSettingsSliderHor';

const meta: Meta<typeof Columns> = {
  title: 'Design System/Layout/Columns',
  component: Columns,
  parameters: { layout: 'fullscreen' },
};

export default meta;
type Story = StoryObj<typeof Columns>;

const columnContent = [
  ['Agent runs', '126'],
  ['Success rate', '98.4%'],
  ['Median latency', '842 ms'],
] as const;

function MetricsColumn({ title }: { title: string }) {
  return (
    <Column>
      <Column.Toolbar>
        <h2 className="text-heading text-foreground">{title}</h2>
        <Button icon={<IconSettingsSliderHor />} size="sm" variant="ghost">
          Configure
        </Button>
      </Column.Toolbar>
      <Column.Content>
        {columnContent.map(([label, value]) => (
          <Card key={label}>
            <CardHeader>
              <CardTitle>{value}</CardTitle>
            </CardHeader>
            <CardContent density="compact">
              <CardDescription>{label}</CardDescription>
            </CardContent>
          </Card>
        ))}
      </Column.Content>
    </Column>
  );
}

export const ResponsiveGrid: Story = {
  render: () => (
    <div className="h-144 bg-sidebar p-4">
      <Columns count={2}>
        <MetricsColumn title="Production" />
        <MetricsColumn title="Development" />
      </Columns>
    </div>
  ),
};
