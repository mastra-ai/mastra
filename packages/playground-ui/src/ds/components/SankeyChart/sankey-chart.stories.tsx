import type { DraggableProvided, DropResult, DroppableProvided } from '@hello-pangea/dnd';
import { DragDropContext, Draggable, Droppable } from '@hello-pangea/dnd';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { SankeyChart } from './sankey-chart';
import type { SankeyChartCurveSelection } from './sankey-chart-utils';
import { Sankey, useSankey } from './sankey-context';
import { Checkbox } from '@/ds/components/Checkbox';
import { Field, FieldLabel } from '@/ds/components/Field';
import { IconDotGrid2x3 } from '@/ds/icons/central/IconDotGrid2x3';
import { focusRing } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

const data = [
  { channel: 'Search', region: 'Europe', outcome: 'Won' },
  { channel: 'Search', region: 'Europe', outcome: 'Lost' },
  { channel: 'Search', region: 'North America', outcome: 'Won' },
  { channel: 'Referral', region: 'North America', outcome: 'Won' },
  { channel: 'Referral', region: 'Asia Pacific', outcome: 'Lost' },
  { channel: 'Partner', region: 'Europe', outcome: 'Won' },
];

const columns = [
  { id: 'channel', label: 'Channel' },
  { id: 'region', label: 'Region' },
  { id: 'outcome', label: 'Outcome' },
];

const meta: Meta<typeof SankeyChart> = {
  title: 'Metrics/SankeyChart',
  component: SankeyChart,
  parameters: { layout: 'fullscreen' },
};

export default meta;
type Story = StoryObj<typeof SankeyChart>;

export const Default: Story = {
  render: () => (
    <div className="w-full p-8">
      <Sankey data={data} columns={columns}>
        <SankeyChart />
      </Sankey>
    </div>
  ),
};

// Counted links between stages, like a theme flow: what users came for, how the agent handled it, how it ended.
const flowColumns = [
  { id: 'goal', label: 'Goal' },
  { id: 'approach', label: 'Approach' },
  { id: 'outcome', label: 'Outcome' },
];

const flowNodes = [
  { id: 'goal-refund', columnId: 'goal', label: 'Request a refund', value: 1840 },
  { id: 'goal-order', columnId: 'goal', label: 'Track an order', value: 1312 },
  { id: 'goal-plan', columnId: 'goal', label: 'Change plan', value: 764 },
  { id: 'goal-other', columnId: 'goal', label: 'Other', value: 402 },
  { id: 'approach-tool', columnId: 'approach', label: 'Looked up the order', value: 2210 },
  { id: 'approach-policy', columnId: 'approach', label: 'Quoted the policy', value: 1306 },
  { id: 'approach-handoff', columnId: 'approach', label: 'Handed off to a person', value: 802 },
  { id: 'outcome-resolved', columnId: 'outcome', label: 'Resolved', value: 2894 },
  { id: 'outcome-escalated', columnId: 'outcome', label: 'Escalated', value: 951 },
  { id: 'outcome-abandoned', columnId: 'outcome', label: 'Abandoned', value: 473 },
];

const flowLinks = [
  { source: 'goal-refund', target: 'approach-tool', value: 980 },
  { source: 'goal-refund', target: 'approach-policy', value: 512 },
  { source: 'goal-refund', target: 'approach-handoff', value: 348 },
  { source: 'goal-order', target: 'approach-tool', value: 1104 },
  { source: 'goal-order', target: 'approach-policy', value: 208 },
  { source: 'goal-plan', target: 'approach-policy', value: 462 },
  { source: 'goal-plan', target: 'approach-handoff', value: 302 },
  { source: 'goal-other', target: 'approach-tool', value: 126 },
  { source: 'goal-other', target: 'approach-policy', value: 124 },
  { source: 'goal-other', target: 'approach-handoff', value: 152 },
  { source: 'approach-tool', target: 'outcome-resolved', value: 1820 },
  { source: 'approach-tool', target: 'outcome-escalated', value: 214 },
  { source: 'approach-tool', target: 'outcome-abandoned', value: 176 },
  { source: 'approach-policy', target: 'outcome-resolved', value: 874 },
  { source: 'approach-policy', target: 'outcome-escalated', value: 205 },
  { source: 'approach-policy', target: 'outcome-abandoned', value: 227 },
  { source: 'approach-handoff', target: 'outcome-resolved', value: 200 },
  { source: 'approach-handoff', target: 'outcome-escalated', value: 532 },
  { source: 'approach-handoff', target: 'outcome-abandoned', value: 70 },
];

export const FromLinks: Story = {
  render: () => (
    <div className="w-full p-8">
      <Sankey columns={flowColumns} nodes={flowNodes} links={flowLinks}>
        <SankeyChart
          height={440}
          onNodeClick={() => {}}
          isNodeClickable={selection => selection.value !== 'goal-other'}
        />
      </Sankey>
    </div>
  ),
};

function UserLandControls() {
  const { columns: controlColumns, toggleColumn, reorderColumns } = useSankey();
  const visibleColumns = controlColumns.filter(column => column.visible);

  const handleDragEnd = (result: DropResult) => {
    if (!result.destination) return;
    reorderColumns(result.source.index, result.destination.index);
  };

  return (
    <DragDropContext onDragEnd={handleDragEnd}>
      <Droppable droppableId="sankey-story-columns" direction="horizontal">
        {(provided: DroppableProvided) => (
          <div ref={provided.innerRef} {...provided.droppableProps} className="flex flex-wrap items-center gap-2">
            {controlColumns.map(column => {
              const checkbox = (
                <Field orientation="horizontal">
                  <Checkbox
                    checked={column.visible}
                    onCheckedChange={() => toggleColumn(column.id)}
                    aria-label={`Include ${column.label}`}
                  />
                  <FieldLabel size="smaller">{column.label}</FieldLabel>
                </Field>
              );

              if (!column.visible) {
                return (
                  <div
                    key={column.id}
                    className="rounded-md border border-border bg-background px-2.5 py-1.5 text-caption text-foreground"
                  >
                    {checkbox}
                  </div>
                );
              }

              const visibleIndex = visibleColumns.findIndex(item => item.id === column.id);
              return (
                <Draggable key={column.id} draggableId={column.id} index={visibleIndex}>
                  {(dragProvided: DraggableProvided) => (
                    <div
                      ref={dragProvided.innerRef}
                      {...dragProvided.draggableProps}
                      className="flex items-center gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-caption text-foreground"
                    >
                      {checkbox}
                      <button
                        type="button"
                        {...dragProvided.dragHandleProps}
                        className={cn('rounded-sm text-muted-foreground', focusRing)}
                        aria-label={`Reorder ${column.label}`}
                      >
                        <IconDotGrid2x3 className="size-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </Draggable>
              );
            })}
            {provided.placeholder}
          </div>
        )}
      </Droppable>
    </DragDropContext>
  );
}

export const Interactive: Story = {
  render: () => (
    <div className="w-full p-8">
      <Sankey data={data} columns={columns}>
        <div className="flex min-w-0 flex-col gap-4">
          <UserLandControls />
          <SankeyChart />
        </div>
      </Sankey>
    </div>
  ),
};

export const ClickableCurves: Story = {
  render: function ClickableCurvesStory() {
    const [selection, setSelection] = useState<SankeyChartCurveSelection>();

    return (
      <div className="w-full space-y-4 p-8">
        <Sankey data={data} columns={columns}>
          <SankeyChart onCurveClick={setSelection} />
        </Sankey>
        <div className="rounded-md border border-border bg-background p-3 text-caption text-muted-foreground">
          {selection
            ? `${selection.source.column.label}: ${selection.source.value} → ${selection.target.column.label}: ${selection.target.value} (${selection.records.length} records)`
            : 'Select a curve to inspect its records.'}
        </div>
      </div>
    );
  },
};

// mirrors the Intelligence page: four uppercased signal columns inside a full-bleed card
const signalData = [
  { goal: 'Resolve billing issue', outcome: 'Resolved', behavior: 'Escalated', sentiment: 'Frustrated' },
  { goal: 'Resolve billing issue', outcome: 'Abandoned', behavior: 'Retried', sentiment: 'Frustrated' },
  { goal: 'Find documentation', outcome: 'Resolved', behavior: 'Self-served', sentiment: 'Neutral' },
  { goal: 'Find documentation', outcome: 'Resolved', behavior: 'Retried', sentiment: 'Satisfied' },
  { goal: 'Configure integration', outcome: 'Deflected', behavior: 'Escalated', sentiment: 'Neutral' },
  { goal: 'Configure integration', outcome: 'Resolved', behavior: 'Self-served', sentiment: 'Satisfied' },
];

const signalColumns = [
  { id: 'goal', label: 'GOAL' },
  { id: 'outcome', label: 'OUTCOME' },
  { id: 'behavior', label: 'BEHAVIOR' },
  { id: 'sentiment', label: 'SENTIMENT' },
];

export const SignalColumnHeaders: Story = {
  render: () => (
    <div className="w-full p-8">
      <div className="rounded-lg border border-border">
        <Sankey data={signalData} columns={signalColumns}>
          <SankeyChart height={420} margin={{ top: 64, right: 32, bottom: 24, left: 32 }} />
        </Sankey>
      </div>
    </div>
  ),
};

export const Empty: Story = {
  render: () => (
    <div className="w-full p-8">
      <Sankey data={[]} columns={columns}>
        <SankeyChart />
      </Sankey>
    </div>
  ),
};

const semanticNodeColors = new Map([
  ['Search', 'var(--chart-blue)'],
  ['Referral', 'var(--chart-purple)'],
  ['Partner', 'var(--chart-orange)'],
  ['Europe', 'var(--chart-amber)'],
  ['North America', 'var(--chart-green)'],
  ['Asia Pacific', 'var(--chart-pink)'],
  ['Won', 'var(--chart-blue)'],
  ['Lost', 'var(--chart-red)'],
]);

export const SemanticColors: Story = {
  render: () => (
    <div className="w-full p-8">
      <Sankey data={data} columns={columns}>
        <SankeyChart getNodeColor={({ value }) => semanticNodeColors.get(String(value)) ?? 'var(--span-other)'} />
      </Sankey>
    </div>
  ),
};
