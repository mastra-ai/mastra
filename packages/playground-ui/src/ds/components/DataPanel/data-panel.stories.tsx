import type { Meta, StoryObj } from '@storybook/react-vite';
import { Badge } from '../Badge';
import { Button } from '../Button';
import { TooltipProvider } from '../Tooltip';
import { DataPanel } from './data-panel';
import type { DataPanelProps } from './data-panel-root';
import { IconCalendarClock4 } from '@/ds/icons/central/IconCalendarClock4';
import { IconRobot } from '@/ds/icons/central/IconRobot';
import { IconStopwatch } from '@/ds/icons/central/IconStopwatch';

const meta: Meta<typeof DataPanel> = {
  title: 'Design System/Composite/DataPanel',
  component: DataPanel,
  decorators: [
    Story => (
      <TooltipProvider>
        <div className="h-150 p-4">
          <Story />
        </div>
      </TooltipProvider>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: [
          'A detail panel: a header (heading, inline metadata, actions, close) over a scrolling body.',
          '',
          '`DataPanel` is the card in the normal document flow, docked beside the page. The parent controls',
          'mounting and size; give it a constrained height so `DataPanel.Content` can scroll.',
          '',
          'In a drawer, put the parts straight into `DrawerContent`, which is the card there (see `Feedback/Drawer`).',
          '',
          'This is the pattern behind the observability trace / span / log detail views, shared by',
          'both the local Studio and Cloud Studio.',
        ].join('\n'),
      },
    },
  },
};

export default meta;
type Story = StoryObj<DataPanelProps>;

export const Default: Story = {
  render: () => (
    <DataPanel title="Span details">
      <DataPanel.Header>
        <DataPanel.Heading>Span Details</DataPanel.Heading>
        <DataPanel.HeaderActions>
          <DataPanel.CloseButton onClick={() => {}} />
        </DataPanel.HeaderActions>
      </DataPanel.Header>
      <DataPanel.Content>
        <p className="text-caption text-muted-foreground">Panel content goes here.</p>
      </DataPanel.Content>
    </DataPanel>
  ),
};

export const WithNavigation: Story = {
  render: () => (
    <DataPanel title="Trace abc123">
      <DataPanel.Header>
        <DataPanel.Heading>
          <b>Trace</b> abc123
        </DataPanel.Heading>
        <DataPanel.HeaderActions>
          <DataPanel.NextPrevNav onPrevious={() => {}} onNext={() => {}} />
          <DataPanel.CloseButton onClick={() => {}} />
        </DataPanel.HeaderActions>
      </DataPanel.Header>
      <DataPanel.Content>
        <p className="text-caption text-muted-foreground">Navigate between items with the arrows.</p>
      </DataPanel.Content>
    </DataPanel>
  ),
};

export const WithMetadata: Story = {
  render: () => (
    <DataPanel title="Trace abc123">
      <DataPanel.Header>
        <DataPanel.HeaderContent>
          <DataPanel.Heading>
            Trace <b>abc123</b>
          </DataPanel.Heading>
          <DataPanel.Metadata>
            <DataPanel.Meta as="a" href="#" icon={<IconRobot />} tooltip="Agent">
              weather-agent
            </DataPanel.Meta>
            <DataPanel.Meta icon={<IconCalendarClock4 />} tooltip="Started at 2024-01-01 10:00:00">
              2 min ago
            </DataPanel.Meta>
            <DataPanel.Meta icon={<IconStopwatch />} tooltip="Duration 1,234ms">
              1.2s
            </DataPanel.Meta>
          </DataPanel.Metadata>
        </DataPanel.HeaderContent>
        <DataPanel.HeaderActions>
          <Button variant="primary" size="md">
            Score trace
          </Button>
          <DataPanel.NextPrevNav onPrevious={() => {}} onNext={() => {}} />
          <DataPanel.CloseButton onClick={() => {}} />
        </DataPanel.HeaderActions>
      </DataPanel.Header>
      <DataPanel.Content>
        <p className="text-caption text-muted-foreground">Metadata renders inline next to the heading and truncates.</p>
      </DataPanel.Content>
    </DataPanel>
  ),
};

export const BesidePage: Story = {
  render: () => (
    <div className="grid h-full grid-cols-[1fr_minmax(0,28rem)] gap-4">
      <div className="rounded-xl border border-dashed border-border p-4">
        <p className="text-caption text-muted-foreground">Page content</p>
      </div>
      <DataPanel title="Span abc123">
        <DataPanel.Header>
          <DataPanel.HeaderContent>
            <DataPanel.Heading>
              Span <b>abc123</b>
            </DataPanel.Heading>
            <DataPanel.Metadata>
              <DataPanel.Meta icon={<IconRobot />} tooltip="Agent">
                weather-agent
              </DataPanel.Meta>
              <DataPanel.Meta icon={<IconStopwatch />} tooltip="Duration 1,234ms">
                1.2s
              </DataPanel.Meta>
            </DataPanel.Metadata>
          </DataPanel.HeaderContent>
          <DataPanel.HeaderActions>
            <DataPanel.NextPrevNav onPrevious={() => {}} onNext={() => {}} />
            <DataPanel.CloseButton onClick={() => {}} />
          </DataPanel.HeaderActions>
        </DataPanel.Header>
        <DataPanel.Content>
          {Array.from({ length: 40 }, (_, i) => (
            <p key={i} className="text-caption text-muted-foreground">
              Inline content line {i + 1}
            </p>
          ))}
        </DataPanel.Content>
      </DataPanel>
    </div>
  ),
};

/**
 * A header kept on one row (`wrap={false}`) and ruled even inside a wrapper (`divider="always"`), a pill meta set flush,
 * a destructive section heading, and a body laid out as blocks in line with the heading (`blocks`).
 */
export const HeaderAndBodyOptions: Story = {
  render: () => (
    <div className="grid h-full grid-cols-2 gap-4">
      <DataPanel title="Tool weather-lookup">
        <div>
          <DataPanel.Header wrap={false} divider="always">
            <DataPanel.HeaderContent>
              <DataPanel.Heading>weather-lookup</DataPanel.Heading>
              <DataPanel.Metadata>
                <DataPanel.Meta tooltip="Status" flush>
                  <Badge variant="success">Available</Badge>
                </DataPanel.Meta>
              </DataPanel.Metadata>
            </DataPanel.HeaderContent>
            <DataPanel.HeaderActions>
              <DataPanel.CloseButton onClick={() => {}} />
            </DataPanel.HeaderActions>
          </DataPanel.Header>
        </div>
        <DataPanel.Content blocks>
          <DataPanel.SectionHeading>Input</DataPanel.SectionHeading>
          <DataPanel.SectionHeading tone="destructive">Failed calls</DataPanel.SectionHeading>
        </DataPanel.Content>
      </DataPanel>
      <DataPanel title="Spans">
        <DataPanel.Header>
          <DataPanel.Heading>Spans</DataPanel.Heading>
        </DataPanel.Header>
        <DataPanel.Content flush>
          <p className="border-b border-border px-3 py-2 text-caption text-muted-foreground">
            A flush body runs to the panel&apos;s edges.
          </p>
        </DataPanel.Content>
      </DataPanel>
    </div>
  ),
};

export const NoData: Story = {
  render: () => (
    <DataPanel title="Empty panel">
      <DataPanel.Header>
        <DataPanel.Heading>Empty Panel</DataPanel.Heading>
        <DataPanel.HeaderActions>
          <DataPanel.CloseButton onClick={() => {}} />
        </DataPanel.HeaderActions>
      </DataPanel.Header>
      <DataPanel.NoData />
    </DataPanel>
  ),
};

export const Loading: Story = {
  render: () => (
    <DataPanel title="Loading panel">
      <DataPanel.Header>
        <DataPanel.Heading>Loading Panel</DataPanel.Heading>
        <DataPanel.HeaderActions>
          <DataPanel.CloseButton onClick={() => {}} />
        </DataPanel.HeaderActions>
      </DataPanel.Header>
      <DataPanel.LoadingData>Fetching trace data...</DataPanel.LoadingData>
    </DataPanel>
  ),
};

export const DisabledNav: Story = {
  render: () => (
    <DataPanel title="First item">
      <DataPanel.Header>
        <DataPanel.Heading>
          <b>First Item</b> (no previous)
        </DataPanel.Heading>
        <DataPanel.HeaderActions>
          <DataPanel.NextPrevNav onNext={() => {}} />
          <DataPanel.CloseButton onClick={() => {}} />
        </DataPanel.HeaderActions>
      </DataPanel.Header>
      <DataPanel.Content>
        <p className="text-caption text-muted-foreground">
          Previous button is disabled because onPrevious is undefined.
        </p>
      </DataPanel.Content>
    </DataPanel>
  ),
};
