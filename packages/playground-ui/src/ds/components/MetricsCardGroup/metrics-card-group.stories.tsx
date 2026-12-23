import type { Meta, StoryObj } from '@storybook/react-vite';
import { KpiCard, KpiCardChange } from '../KpiCard';
import { MetricsCardGroup } from './metrics-card-group';
import { IconChatBubbles } from '@/ds/icons/central/IconChatBubbles';
import { IconChip } from '@/ds/icons/central/IconChip';
import { IconCoins } from '@/ds/icons/central/IconCoins';
import { IconHashtag } from '@/ds/icons/central/IconHashtag';
import { IconPlay } from '@/ds/icons/central/IconPlay';
import { IconRobot } from '@/ds/icons/central/IconRobot';

const meta: Meta<typeof MetricsCardGroup> = {
  title: 'Metrics/MetricsCardGroup',
  component: MetricsCardGroup,
  parameters: {
    layout: 'padded',
  },
};

export default meta;
type Story = StoryObj<typeof MetricsCardGroup>;

const kpis = [
  {
    label: 'Agent runs',
    icon: <IconRobot />,
    value: '12.3k',
    change: <KpiCardChange changePct={15.3} previous="10.7k" comparison="vs previous 24h" />,
  },
  {
    label: 'Model cost',
    icon: <IconCoins />,
    value: '$75.21',
    change: <KpiCardChange changePct={-45.3} previous="$137.52" comparison="vs previous 24h" lowerIsBetter />,
  },
  {
    label: 'Tokens',
    icon: <IconHashtag />,
    value: '8.2M',
    change: <KpiCardChange changePct={-12.5} previous="9.4M" comparison="vs previous 24h" />,
  },
];

export const KpiCards: Story = {
  render: args => (
    <MetricsCardGroup {...args}>
      {kpis.map(kpi => (
        <KpiCard key={kpi.label} {...kpi} />
      ))}
    </MetricsCardGroup>
  ),
};

/** Two cards at 50rem, where groups of three or more switch to three columns: these keep two, without an empty column. */
export const TwoKpiCardsAtMediumWidth: Story = {
  render: args => (
    <div className="w-200">
      <MetricsCardGroup {...args}>
        {kpis.slice(0, 2).map(kpi => (
          <KpiCard key={kpi.label} {...kpi} />
        ))}
      </MetricsCardGroup>
    </div>
  ),
};

/** Six cards at 75rem stay three and three, rather than leave one alone on a second row. */
export const SixKpiCards: Story = {
  render: args => (
    <div style={{ width: '75rem' }}>
      <MetricsCardGroup {...args}>
        {kpis.map(kpi => (
          <KpiCard key={kpi.label} {...kpi} />
        ))}
        <KpiCard label="Threads" icon={<IconChatBubbles />} value="1,204" />
        <KpiCard label="Running now" icon={<IconPlay />} value="3" />
        <KpiCard label="vCPU used" icon={<IconChip />} value="412 h" />
      </MetricsCardGroup>
    </div>
  ),
};

export const MixedStates: Story = {
  render: args => (
    <MetricsCardGroup {...args}>
      <KpiCard
        label="Agent runs"
        icon={<IconRobot />}
        value="12.3k"
        change={<KpiCardChange changePct={15.3} previous="10.7k" />}
      />
      <KpiCard label="Model cost" icon={<IconCoins />} isLoading />
      <KpiCard label="Tokens" icon={<IconHashtag />} />
      <KpiCard label="Threads" icon={<IconChatBubbles />} error />
    </MetricsCardGroup>
  ),
};
