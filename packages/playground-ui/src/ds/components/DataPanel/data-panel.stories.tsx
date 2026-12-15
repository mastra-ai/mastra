import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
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
        <Story />
      </TooltipProvider>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: [
          'Detail panel rendered as a Base UI Drawer dialog: portaled to the right edge of the page,',
          'with backdrop, focus trap, Escape / backdrop-click / swipe dismissal.',
          'The Drawer is an implementation detail — the visible chrome is the DataPanel itself.',
          '',
          'Rendering a `DataPanel` inside another one stacks them natively (Base UI nested drawers).',
          '',
          'Pass `variant="inline"` to render the same card in the normal document flow instead (no portal,',
          'backdrop, focus trap or dismissal). The parent controls mounting and size; give it a constrained',
          'height so `DataPanel.Content` can scroll.',
          '',
          'This is the pattern behind the observability trace / span / log detail views, shared by',
          'both the local Studio and Cloud Studio. For a wide modal with a hidden close tab, see `Layout/SideDialog`.',
        ].join('\n'),
      },
    },
  },
};

export default meta;
type Story = StoryObj<DataPanelProps>;

export const Default: Story = {
  render: () => (
    <DataPanel open title="Span details">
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
    <DataPanel open title="Trace abc123">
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
    <DataPanel open title="Trace abc123">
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

export const Inline: Story = {
  render: () => (
    <div className="grid h-150 grid-cols-1 gap-4 p-4 md:grid-cols-[1fr_minmax(0,28rem)]">
      <div className="rounded-xl border border-dashed border-border p-4">
        <p className="text-caption text-muted-foreground">Page content</p>
      </div>
      <DataPanel variant="inline" title="Span abc123">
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
    <div className="grid h-150 grid-cols-1 gap-4 p-4 md:grid-cols-2">
      <DataPanel variant="inline" title="Tool weather-lookup">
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
      <DataPanel variant="inline" title="Spans">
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
    <DataPanel open title="Empty panel">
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
    <DataPanel open title="Loading panel">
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

export const Wide: Story = {
  render: () => (
    <DataPanel open title="Wide panel" size="wide">
      <DataPanel.Header>
        <DataPanel.Heading>Wide Panel</DataPanel.Heading>
        <DataPanel.HeaderActions>
          <DataPanel.CloseButton onClick={() => {}} />
        </DataPanel.HeaderActions>
      </DataPanel.Header>
      <DataPanel.Content>
        <p className="text-caption text-muted-foreground">
          <code>size=&quot;wide&quot;</code> takes 80% of the viewport for multi-column content;{' '}
          <code>size=&quot;full&quot;</code> covers it entirely.
        </p>
      </DataPanel.Content>
    </DataPanel>
  ),
};

export const DisabledNav: Story = {
  render: () => (
    <DataPanel open title="First item">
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

const StackedDemo = () => {
  const [outerOpen, setOuterOpen] = useState(false);
  const [innerOpen, setInnerOpen] = useState(false);

  return (
    <div className="p-8">
      <Button onClick={() => setOuterOpen(true)}>Open span details</Button>

      <DataPanel open={outerOpen} onClose={() => setOuterOpen(false)} title="Span details">
        <DataPanel.Header>
          <DataPanel.Heading>
            <b>Span</b> agent.generate
          </DataPanel.Heading>
          <DataPanel.HeaderActions>
            <DataPanel.CloseButton onClick={() => setOuterOpen(false)} />
          </DataPanel.HeaderActions>
        </DataPanel.Header>
        <DataPanel.Content>
          <p className="text-caption text-muted-foreground">
            Escape, backdrop click or the close button dismiss this panel. Open a nested panel to stack a second one on
            top.
          </p>
          <Button onClick={() => setInnerOpen(true)}>Open nested panel</Button>

          <DataPanel
            open={innerOpen}
            onClose={() => setInnerOpen(false)}
            title="Score details"
            className="ml-auto w-80"
          >
            <DataPanel.Header>
              <DataPanel.Heading>
                <b>Score</b> answer-relevancy
              </DataPanel.Heading>
              <DataPanel.HeaderActions>
                <DataPanel.CloseButton onClick={() => setInnerOpen(false)} />
              </DataPanel.HeaderActions>
            </DataPanel.Header>
            <DataPanel.Content>
              <p className="text-caption text-muted-foreground">
                Escape only closes this top-most panel; the parent stays open underneath.
              </p>
            </DataPanel.Content>
          </DataPanel>
        </DataPanel.Content>
      </DataPanel>
    </div>
  );
};

export const Stacked: Story = {
  render: () => <StackedDemo />,
};

const SiblingsWithDepthDemo = () => {
  const [resultOpen, setResultOpen] = useState(false);
  const [scoreOpen, setScoreOpen] = useState(false);

  const closeResult = () => {
    setScoreOpen(false);
    setResultOpen(false);
  };

  return (
    <div className="p-8">
      <Button onClick={() => setResultOpen(true)}>Open result</Button>

      <DataPanel open={resultOpen} onClose={closeResult} title="Result" depth={1}>
        <DataPanel.Header>
          <DataPanel.Heading>
            <b>Result</b> item-42
          </DataPanel.Heading>
          <DataPanel.HeaderActions>
            <DataPanel.CloseButton onClick={closeResult} />
          </DataPanel.HeaderActions>
        </DataPanel.Header>
        <DataPanel.Content>
          <p className="text-caption text-muted-foreground">
            The score panel is a <b>sibling</b> drawer (not nested in the DOM) rendered after this one with a higher{' '}
            <code>depth</code>, so it is narrower and this panel peeks out on the left.
          </p>
          <Button onClick={() => setScoreOpen(true)}>Open score</Button>
        </DataPanel.Content>
      </DataPanel>

      <DataPanel open={scoreOpen} onClose={() => setScoreOpen(false)} title="Score" depth={2}>
        <DataPanel.Header>
          <DataPanel.Heading>
            <b>Score</b> answer-relevancy
          </DataPanel.Heading>
          <DataPanel.HeaderActions>
            <DataPanel.CloseButton onClick={() => setScoreOpen(false)} />
          </DataPanel.HeaderActions>
        </DataPanel.Header>
        <DataPanel.Content>
          <p className="text-caption text-muted-foreground">
            Escape closes this panel first; the result stays open beneath.
          </p>
        </DataPanel.Content>
      </DataPanel>
    </div>
  );
};

export const SiblingsWithDepth: Story = {
  render: () => <SiblingsWithDepthDemo />,
};
