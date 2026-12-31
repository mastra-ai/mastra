import type { Meta, StoryObj } from '@storybook/react-vite';
import { CompactNumber } from '../CompactNumber';
import { StatusDot } from '../StatusIndicators';
import { KpiCard } from './kpi-card';
import { KpiCardChange } from './kpi-card-change';
import { IconClock } from '@/ds/icons/central/IconClock';
import { IconCoins } from '@/ds/icons/central/IconCoins';
import { IconGauge } from '@/ds/icons/central/IconGauge';
import { IconHashtag } from '@/ds/icons/central/IconHashtag';
import { IconRobot } from '@/ds/icons/central/IconRobot';

const meta: Meta<typeof KpiCard> = {
  title: 'Metrics/KpiCard',
  component: KpiCard,
  parameters: {
    layout: 'centered',
  },
  decorators: [Story => <div style={{ width: '20rem' }}>{Story()}</div>],
};

export default meta;
type Story = StoryObj<typeof KpiCard>;

/** The change badge names the window and the previous value on hover. */
export const WithPositiveChange: Story = {
  args: {
    label: 'Agent runs',
    icon: <IconRobot />,
    value: <CompactNumber value={12310} />,
    change: <KpiCardChange changePct={15.3} comparison="vs previous 24h" previous="10,676" />,
  },
};

export const WithNegativeChange: Story = {
  args: {
    label: 'Tokens',
    icon: <IconHashtag />,
    value: '8.2k',
    change: <KpiCardChange changePct={-12.5} previous="9.4k" />,
  },
};

export const LowerIsBetter: Story = {
  args: {
    label: 'Model cost',
    icon: <IconCoins />,
    value: <CompactNumber value={1284.37} currency="USD" />,
    change: <KpiCardChange changePct={-8.2} previous="$1,399.12" lowerIsBetter />,
  },
};

/** Nothing to compare against: the value stands alone. */
export const NoPreviousValue: Story = {
  args: { label: 'Avg score', icon: <IconGauge />, value: '0.842' },
};

/** The same size as the loaded card: the label and icon stay, a skeleton holds the value's place. */
export const Loading: Story = {
  args: { label: 'Agent runs', icon: <IconRobot />, isLoading: true },
};

export const NoData: Story = {
  args: { label: 'Agent runs', icon: <IconRobot /> },
};

export const Error: Story = {
  args: { label: 'Agent runs', icon: <IconRobot />, error: true },
};

/** A newer figure loads over the one shown. */
export const Updating: Story = {
  args: {
    label: 'Agent runs',
    icon: <IconRobot />,
    value: '12.3k',
    change: <KpiCardChange changePct={15.3} previous="10.7k" />,
    updating: true,
  },
};

const firing = { label: 'Firing', tone: 'error', description: 'The condition holds for at least one group.' } as const;

/** A status before the value and a short note after it, e.g. an alert's reading. */
export const WithIndicatorAndAside: Story = {
  args: {
    label: 'State',
    icon: <IconClock />,
    indicator: <StatusDot status={firing} presentation={() => firing} variant="static" decorative />,
    value: firing.label,
    aside: '2 of 14 groups',
  },
};
