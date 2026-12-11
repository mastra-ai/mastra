import { MastraReactProvider } from '@mastra/react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { dashboardStoryFetch, STORY_BASE_URL } from '../../../../.storybook/fixtures/dashboards';
import { MetricsProvider } from '../../metrics/hooks/use-metrics';
import type { DatePreset, DateRange } from '../../metrics/hooks/use-metrics';
import { DashboardHostWidget } from '../__tests__/fixtures/dashboard-host-widget';
import { METRICS_DASHBOARD } from '../metrics-dashboard';
import { DashboardRenderer } from './dashboard-renderer';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';

type Args = { selectable: boolean };

const time = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/**
 * A host narrowing its page's range to what the user drags across on a chart, as Platform's custom
 * dashboards can: it passes `onRangeSelect` to each widget from `renderWidget`.
 */
function RangeSelectHost({ selectable }: Args) {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  const [preset, setPreset] = useState<DatePreset>('24h');
  const [customRange, setCustomRange] = useState<DateRange>();
  const zoomed = preset === 'custom' && customRange?.from && customRange.to;

  return (
    <MastraReactProvider baseUrl={STORY_BASE_URL} customFetch={dashboardStoryFetch}>
      <QueryClientProvider client={queryClient}>
        <MetricsProvider
          preset={preset}
          customRange={customRange}
          filterTokens={[]}
          onPresetChange={setPreset}
          onCustomRangeChange={setCustomRange}
          onFilterTokensChange={() => {}}
        >
          <div className="space-y-3 p-4">
            <div className="flex min-h-8 items-center gap-3">
              <Txt variant="body-sm" tone="muted">
                {zoomed
                  ? `Range: ${time.format(customRange.from)} – ${time.format(customRange.to)}`
                  : selectable
                    ? 'Last 24 hours. Drag across two or more bars or points of a chart to narrow the range.'
                    : 'Last 24 hours. No `onRangeSelect`: charts offer no drag.'}
              </Txt>
              {zoomed && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setPreset('24h');
                    setCustomRange(undefined);
                  }}
                >
                  Reset
                </Button>
              )}
            </div>
            <DashboardRenderer
              renderWidget={widget => (
                <DashboardHostWidget
                  {...widget}
                  onRangeSelect={
                    selectable
                      ? range => {
                          setPreset('custom');
                          setCustomRange(range);
                        }
                      : undefined
                  }
                />
              )}
              definition={METRICS_DASHBOARD}
              scope="project"
              onDrilldown={() => {}}
            />
          </div>
        </MetricsProvider>
      </QueryClientProvider>
    </MastraReactProvider>
  );
}

const meta: Meta<typeof RangeSelectHost> = {
  title: 'Dashboards/DashboardRenderer/Range select',
  component: RangeSelectHost,
  parameters: { layout: 'fullscreen' },
  argTypes: {
    selectable: { description: 'Pass `onRangeSelect` to each widget, so its charts can be dragged across.' },
  },
  args: { selectable: true },
};

export default meta;

type Story = StoryObj<typeof RangeSelectHost>;

/** Drag across a chart's bars or points: the page narrows to that span, and Reset goes back to 24 hours. */
export const Default: Story = {};

/** No `onRangeSelect`: the charts keep their click drilldown and offer no drag. */
export const WithoutRangeSelect: Story = { args: { selectable: false } };
