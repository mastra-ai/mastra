// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SankeyChart } from './sankey-chart';
import type { SankeyChartNodeSelection } from './sankey-chart-utils';
import { Sankey, useSankey } from './sankey-context';
import { buildSankeyColorMap } from './sankeyColor';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.stubGlobal('PointerEvent', MouseEvent);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(320);
});

const data = [
  { channel: 'Search', region: 'EU', outcome: 'Won' },
  { channel: 'Search', region: 'EU', outcome: 'Lost' },
  { channel: 'Search', region: 'US', outcome: 'Won' },
  { channel: 'Referral', region: 'US', outcome: 'Won' },
];

const columns = [
  { id: 'channel', label: 'Channel' },
  { id: 'region', label: 'Region' },
  { id: 'outcome', label: 'Outcome' },
];

function TestControls() {
  const { columns: controlColumns, toggleColumn, reorderColumns } = useSankey();

  return (
    <div>
      {controlColumns.map(column => (
        <button key={column.id} type="button" onClick={() => toggleColumn(column.id)}>
          {column.visible ? 'Hide' : 'Show'} {column.label}
        </button>
      ))}
      <button type="button" onClick={() => reorderColumns(1, 0)}>
        Move second column first
      </button>
    </div>
  );
}

function Example({
  onCurveClick,
  onNodeClick,
  isNodeClickable,
  columnOrder,
  onColumnOrderChange,
  visibleColumnIds,
  onVisibleColumnIdsChange,
  getColumnColor,
}: {
  onCurveClick?: (selection: unknown) => void;
  onNodeClick?: (selection: unknown) => void;
  isNodeClickable?: (selection: SankeyChartNodeSelection) => boolean;
  columnOrder?: Array<string>;
  onColumnOrderChange?: (columnOrder: Array<string>) => void;
  visibleColumnIds?: Array<string>;
  onVisibleColumnIdsChange?: (columnIds: Array<string>) => void;
  getColumnColor?: (column: (typeof columns)[number]) => string;
}) {
  return (
    <Sankey
      data={data}
      columns={columns}
      columnOrder={columnOrder}
      onColumnOrderChange={onColumnOrderChange}
      visibleColumnIds={visibleColumnIds}
      onVisibleColumnIdsChange={onVisibleColumnIdsChange}
      getColumnColor={getColumnColor}
    >
      <TestControls />
      <SankeyChart onCurveClick={onCurveClick} onNodeClick={onNodeClick} isNodeClickable={isNodeClickable} />
    </Sankey>
  );
}

describe('SankeyChart', () => {
  it('reports when the renderer is used outside its provider', () => {
    expect(() => render(<SankeyChart />)).toThrow('SankeyChart must be used within Sankey');
  });

  it('reports when the controls hook is used outside its provider', () => {
    function InvalidControls() {
      useSankey();
      return undefined;
    }

    expect(() => render(<InvalidControls />)).toThrow('useSankey must be used within Sankey');
  });

  it('renders the supplied columns', async () => {
    render(
      <Sankey data={data} columns={columns}>
        <SankeyChart />
      </Sankey>,
    );

    expect(await screen.findAllByText('Channel')).not.toHaveLength(0);
    expect(screen.queryByText('Select at least two columns with data to display a flow')).toBeNull();
  });

  describe('when the caller separates node identity from its display label', () => {
    it('renders equal labels as distinct nodes', async () => {
      const { container } = render(
        <Sankey
          data={[
            { channel: 'channel-one', channelLabel: 'Shared channel', region: 'eu', regionLabel: 'Europe' },
            { channel: 'channel-two', channelLabel: 'Shared channel', region: 'us', regionLabel: 'United States' },
          ]}
          columns={columns.slice(0, 2)}
          getRecordNodeId={(record, column) => String(record[column.id])}
          getRecordNodeLabel={(record, column) => String(record[`${column.id}Label`])}
        >
          <SankeyChart />
        </Sankey>,
      );

      await screen.findAllByText('Shared channel');
      expect(
        [...container.querySelectorAll('svg text')].filter(node => node.textContent === 'Shared channel'),
      ).toHaveLength(2);
    });
  });

  describe('when first-column labels have different lengths', () => {
    it('aligns short and truncated labels to the same column edge', async () => {
      const { container } = render(
        <Sankey
          data={[
            { channel: 'Short label', region: 'EU' },
            { channel: 'A deliberately long channel label', region: 'US' },
          ]}
          columns={columns.slice(0, 2)}
          getRecordLayoutWeight={() => 1}
        >
          <SankeyChart />
        </Sankey>,
      );
      await screen.findAllByText('Short label');
      const labels = [...container.querySelectorAll('svg text')];
      const shortLabel = labels.find(node => node.textContent === 'Short label');
      const longLabel = labels.find(node => node.textContent === 'A deliberately long ch…');

      expect(shortLabel?.getAttribute('x')).toBe(longLabel?.getAttribute('x'));
      expect(shortLabel?.getAttribute('text-anchor')).toBe('start');
      expect(longLabel?.getAttribute('text-anchor')).toBe('start');
    });
  });

  describe('when the chart is narrower than its labels need', () => {
    const longChannel = 'A deliberately long channel label';
    const signalsMargin = { top: 64, right: 32, bottom: 24, left: 32 };

    function renderAtWidth(width: number, chartColumns = columns) {
      vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(width);
      return render(
        <Sankey data={[{ channel: longChannel, region: 'EU', outcome: 'Won' }]} columns={chartColumns}>
          <SankeyChart margin={signalsMargin} />
        </Sankey>,
      );
    }

    function getVisibleText(element: Element | undefined) {
      return [...(element?.childNodes ?? [])]
        .filter(node => node.nodeType === Node.TEXT_NODE)
        .map(node => node.textContent)
        .join('');
    }

    it('truncates node labels further than a wide chart does', async () => {
      const findFirstColumnLabel = (container: HTMLElement) =>
        [...container.querySelectorAll('svg text[font-size="10"]')].find(
          label => label.getAttribute('text-anchor') === 'start',
        );

      const wide = renderAtWidth(800);
      await screen.findAllByText('EU');
      const wideLabel = getVisibleText(findFirstColumnLabel(wide.container));
      cleanup();

      const narrow = renderAtWidth(400);
      await screen.findAllByText('EU');
      const narrowLabel = getVisibleText(findFirstColumnLabel(narrow.container));

      expect(wideLabel.endsWith('…')).toBe(true);
      expect(narrowLabel.endsWith('…')).toBe(true);
      expect(narrowLabel.length).toBeLessThan(wideLabel.length);
    });

    it('truncates column headers and keeps the full name in a title', async () => {
      const { container } = renderAtWidth(400, [
        { id: 'channel', label: 'Acquisition channel grouping' },
        { id: 'region', label: 'Region' },
        { id: 'outcome', label: 'Outcome' },
      ]);
      await screen.findAllByText('EU');

      const header = [...container.querySelectorAll('svg text[font-size="12"]')].find(label =>
        label.textContent?.includes('Acquisition'),
      );

      expect(getVisibleText(header).endsWith('…')).toBe(true);
      expect(header?.querySelector('title')?.textContent).toBe('Acquisition channel grouping');
    });
  });

  describe('when current values change within stable layout weights', () => {
    it('changes bar height without moving its center', async () => {
      const renderFrame = (count: number) => (
        <Sankey
          data={[
            { channel: 'Search', channelCount: count, region: 'EU', regionCount: count, count, layoutCount: 10 },
            { channel: 'Referral', channelCount: 8, region: 'US', regionCount: 8, count: 8, layoutCount: 10 },
          ]}
          columns={columns.slice(0, 2)}
          getRecordWeight={record => Number(record.count)}
          getRecordLayoutWeight={record => Number(record.layoutCount)}
          getRecordNodeValue={(record, column) => Number(record[`${column.id}Count`])}
        >
          <SankeyChart />
        </Sankey>
      );
      const { rerender } = render(renderFrame(2));
      const getSearchRect = async () => {
        const node = await screen.findByLabelText(/Search: 2 traces/);
        return node.querySelector('rect');
      };
      const initialRect = await getSearchRect();
      const initialHeight = Number(initialRect?.getAttribute('height'));
      const initialCenter = Number(initialRect?.getAttribute('y')) + initialHeight / 2;

      rerender(renderFrame(8));

      const updatedNode = await screen.findByLabelText(/Search: 8 traces/);
      const updatedRect = updatedNode.querySelector('rect');
      const updatedHeight = Number(updatedRect?.getAttribute('height'));
      const updatedCenter = Number(updatedRect?.getAttribute('y')) + updatedHeight / 2;
      expect(updatedHeight).toBeGreaterThan(initialHeight);
      expect(updatedCenter).toBe(initialCenter);
    });
  });

  describe('when a fixed-geometry flow is disconnected in the middle', () => {
    it('draws each ribbon between its own columns instead of spanning the chart', async () => {
      // Links exist only for goal->outcome and behavior->sentiment. Depth-based
      // layouts would push outcome and sentiment to the rightmost column,
      // stretching both ribbons across the full chart width away from their
      // fixed-position nodes.
      render(
        <Sankey
          data={[
            { goal: 'A', goalCount: 2, outcome: 'B', outcomeCount: 2, count: 2, layoutCount: 2 },
            { behavior: 'C', behaviorCount: 14, sentiment: 'D', sentimentCount: 14, count: 14, layoutCount: 14 },
          ]}
          columns={[
            { id: 'goal', label: 'Goal' },
            { id: 'outcome', label: 'Outcome' },
            { id: 'behavior', label: 'Behavior' },
            { id: 'sentiment', label: 'Sentiment' },
          ]}
          getRecordWeight={record => Number(record.count)}
          getRecordLayoutWeight={record => Number(record.layoutCount)}
          getRecordNodeValue={(record, column) => Number(record[`${column.id}Count`])}
        >
          <SankeyChart />
        </Sankey>,
      );
      await screen.findAllByText('Goal');

      // fixed geometry: width 800, margins 160/160, node width 7
      const left = 160;
      const right = 800 - 160 - 7;
      const pitch = (right - left) / 3;
      const paths = [...document.querySelectorAll<SVGPathElement>('svg path[fill^="url(#sankey-grad"]')];
      const endpoints = paths.map(path => {
        const coordinates =
          path
            .getAttribute('d')
            ?.match(/-?[\d.]+/g)
            ?.map(Number) ?? [];
        const xValues = coordinates.filter((_, index) => index % 2 === 0);
        return { sourceX: xValues[0] ?? 0, targetX: xValues[3] ?? 0 };
      });

      expect(endpoints).toHaveLength(2);
      expect(endpoints[0]?.sourceX).toBeCloseTo(left + 7, 0);
      expect(endpoints[0]?.targetX).toBeCloseTo(left + pitch, 0);
      expect(endpoints[1]?.sourceX).toBeCloseTo(left + pitch * 2 + 7, 0);
      expect(endpoints[1]?.targetX).toBeCloseTo(right, 0);
    });
  });

  describe('when a node label includes a description', () => {
    const description =
      'Looks up relevant knowledge before responding, including all supporting context needed to explain a long theme description without clipping it.';
    const nodeLabel = `Search. ${description}: 1 trace (100%)`;
    const tooltipLabel = `Search: ${description}`;

    function renderDescribedNode() {
      return render(
        <Sankey
          data={[
            {
              channel: 'channel-one',
              channelLabel: `Search\n${description}`,
              region: 'eu',
              regionLabel: 'Europe',
            },
          ]}
          columns={columns.slice(0, 2)}
          getRecordNodeId={(record, column) => String(record[column.id])}
          getRecordNodeLabel={(record, column) => String(record[`${column.id}Label`])}
        >
          <SankeyChart />
        </Sankey>,
      );
    }

    it('shows the description when the node receives focus', async () => {
      renderDescribedNode();
      const node = await screen.findByLabelText(nodeLabel);

      fireEvent.focus(node);

      expect(screen.getByRole('tooltip', { name: tooltipLabel })).not.toBeNull();
    });

    it('shows the description when the node is hovered', async () => {
      renderDescribedNode();
      const node = await screen.findByLabelText(nodeLabel);

      fireEvent.mouseEnter(node);

      expect(screen.getByRole('tooltip', { name: tooltipLabel }).textContent).toContain(description);
    });

    it('keeps the description and ribbons active when the pointer leaves a focused node', async () => {
      const { container } = renderDescribedNode();
      const node = await screen.findByLabelText(nodeLabel);
      fireEvent.focus(node);
      fireEvent.mouseEnter(node);

      fireEvent.mouseLeave(node);

      expect(screen.getByRole('tooltip', { name: tooltipLabel })).not.toBeNull();
      expect(container.querySelector('svg path[fill-opacity]')?.getAttribute('fill-opacity')).toBe('0.75');
    });

    it('shows only the custom tooltip, never a second native title popup', async () => {
      renderDescribedNode();
      const node = await screen.findByLabelText(nodeLabel);

      fireEvent.mouseEnter(node);

      expect(screen.getByRole('tooltip', { name: tooltipLabel })).not.toBeNull();
      expect(node.querySelector('title')).toBeNull();
    });

    it('does not open the theme tooltip when the column header is hovered', async () => {
      const { container } = renderDescribedNode();
      await screen.findByLabelText(nodeLabel);
      const header = [...container.querySelectorAll('svg text[font-size="12"]')].find(
        label => label.textContent === 'Channel',
      );
      if (!header) throw new Error('Column header was not rendered');

      fireEvent.mouseEnter(header);

      expect(screen.queryByRole('tooltip')).toBeNull();
      expect(screen.getByLabelText(nodeLabel).contains(header)).toBe(false);
    });

    it('keeps the description and ribbons active when a hovered node loses focus', async () => {
      const { container } = renderDescribedNode();
      const node = await screen.findByLabelText(nodeLabel);
      fireEvent.mouseEnter(node);
      fireEvent.focus(node);

      fireEvent.blur(node);

      expect(screen.getByRole('tooltip', { name: tooltipLabel })).not.toBeNull();
      expect(container.querySelector('svg path[fill-opacity]')?.getAttribute('fill-opacity')).toBe('0.75');
    });
  });

  describe('when a column description is provided', () => {
    function renderDescribedColumns() {
      return render(
        <Sankey data={data} columns={columns}>
          <SankeyChart
            getColumnDescription={column => (column.id === 'channel' ? 'Where the lead came from.' : undefined)}
          />
        </Sankey>,
      );
    }

    function findColumnHeader(container: HTMLElement, label: string) {
      const header = [...container.querySelectorAll('svg text[font-size="12"]')].find(
        candidate => candidate.textContent === label,
      );
      if (!header) throw new Error(`Column header ${label} was not rendered`);
      return header;
    }

    it('shows the description when the column header is hovered', async () => {
      const { container } = renderDescribedColumns();
      await screen.findAllByText('Channel');
      const header = findColumnHeader(container, 'Channel');

      fireEvent.mouseEnter(header);

      expect(screen.getByRole('tooltip').textContent).toContain('Where the lead came from.');
    });

    it('shows the description when the named column header receives focus', async () => {
      const { container } = renderDescribedColumns();
      await screen.findAllByText('Channel');
      const header = findColumnHeader(container, 'Channel');

      fireEvent.focus(header);

      expect(screen.getByRole('img', { name: 'Channel' })).toBe(header);
      expect(screen.getByRole('tooltip').textContent).toContain('Where the lead came from.');
    });

    it('hides the description again when the header loses focus', async () => {
      const { container } = renderDescribedColumns();
      await screen.findAllByText('Channel');
      const header = findColumnHeader(container, 'Channel');
      fireEvent.focus(header);

      fireEvent.blur(header);

      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it('hides the description again when the pointer leaves the header', async () => {
      const { container } = renderDescribedColumns();
      await screen.findAllByText('Channel');
      const header = findColumnHeader(container, 'Channel');
      fireEvent.mouseEnter(header);

      fireEvent.mouseLeave(header);

      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it('keeps headers without a description inert', async () => {
      const { container } = renderDescribedColumns();
      await screen.findAllByText('Channel');
      const header = findColumnHeader(container, 'Region');

      fireEvent.mouseEnter(header);

      expect(screen.queryByRole('tooltip')).toBeNull();
    });
  });

  describe('when column labels are hidden', () => {
    it('renders no column header text so callers can supply their own header row', async () => {
      const { container } = render(
        <Sankey data={data} columns={columns}>
          <SankeyChart hideColumnLabels />
        </Sankey>,
      );

      await screen.findByText('Search', { selector: 'text' });

      const chartLabels = [...container.querySelectorAll('svg text')].map(element => element.textContent);
      expect(chartLabels).not.toContain('Channel');
      expect(chartLabels).not.toContain('Region');
      expect(chartLabels).not.toContain('Outcome');
    });
  });

  describe('when a node has a long display label', () => {
    it('truncates the visible text and preserves the full accessible label', async () => {
      const longLabel = 'Adding a transcript to a workspace with a very descriptive name';
      const { container } = render(
        <Sankey
          data={[{ channel: 'channel-one', channelLabel: longLabel, region: 'eu', regionLabel: 'Europe' }]}
          columns={columns.slice(0, 2)}
          getRecordNodeId={(record, column) => String(record[column.id])}
          getRecordNodeLabel={(record, column) => String(record[`${column.id}Label`])}
        >
          <SankeyChart />
        </Sankey>,
      );

      await screen.findByText('Adding a transcript to…');
      expect([...container.querySelectorAll('svg title')].map(title => title.textContent)).toContain(longLabel);
      expect(screen.getByLabelText(`${longLabel}: 1 trace (100%)`)).not.toBeNull();
    });
  });

  describe('when the flow comes as counted links', () => {
    const flowColumns = [
      { id: 'a', label: 'A' },
      { id: 'b', label: 'B' },
      { id: 'c', label: 'C' },
    ];
    const nodeX = (container: HTMLElement, label: string) => {
      const node = [...container.querySelectorAll('svg g[tabindex="0"]')].find(element =>
        element.getAttribute('aria-label')?.startsWith(`${label}:`),
      );
      return Number(node?.querySelector('rect')?.getAttribute('x'));
    };

    it('keeps a node that ends mid-flow in its own column', async () => {
      const { container } = render(
        <Sankey
          columns={flowColumns}
          nodes={[
            { id: 'a1', columnId: 'a' },
            { id: 'b1', columnId: 'b' },
            { id: 'b2', columnId: 'b' },
            { id: 'c1', columnId: 'c' },
          ]}
          links={[
            { source: 'a1', target: 'b1', value: 1 },
            { source: 'b1', target: 'c1', value: 1 },
            { source: 'a1', target: 'b2', value: 1 },
          ]}
        >
          <SankeyChart />
        </Sankey>,
      );

      await screen.findByText('b2', { selector: 'text' });
      expect(nodeX(container, 'b2')).toBe(nodeX(container, 'b1'));
      expect(nodeX(container, 'b2')).toBeLessThan(nodeX(container, 'c1'));
    });

    it('keeps a node that starts mid-flow in its own column', async () => {
      const { container } = render(
        <Sankey
          columns={flowColumns}
          nodes={[
            { id: 'a1', columnId: 'a' },
            { id: 'b1', columnId: 'b' },
            { id: 'b2', columnId: 'b' },
            { id: 'c1', columnId: 'c' },
          ]}
          links={[
            { source: 'a1', target: 'b1', value: 1 },
            { source: 'b1', target: 'c1', value: 1 },
            { source: 'b2', target: 'c1', value: 1 },
          ]}
        >
          <SankeyChart />
        </Sankey>,
      );

      await screen.findByText('b2', { selector: 'text' });
      expect(nodeX(container, 'b2')).toBe(nodeX(container, 'b1'));
      expect(nodeX(container, 'b2')).toBeGreaterThan(nodeX(container, 'a1'));
    });
  });

  it('labels each chart column above its nodes', async () => {
    const { container } = render(<Example />);

    await screen.findByText('Search', { selector: 'text' });
    const chartLabels = [...container.querySelectorAll('svg text')].map(element => element.textContent);

    expect(chartLabels).toEqual(expect.arrayContaining(['Channel', 'Region', 'Outcome']));
    const channelLabel = [...container.querySelectorAll('svg text')].find(element => element.textContent === 'Channel');
    const regionLabel = [...container.querySelectorAll('svg text')].find(element => element.textContent === 'Region');
    const outcomeLabel = [...container.querySelectorAll('svg text')].find(element => element.textContent === 'Outcome');
    // edge headers anchor to their node like the node labels do, so they stay inside the margin
    expect(channelLabel?.getAttribute('text-anchor')).toBe('start');
    expect(regionLabel?.getAttribute('text-anchor')).toBe('middle');
    expect(outcomeLabel?.getAttribute('text-anchor')).toBe('end');
    const nodes = [...container.querySelectorAll('svg rect[rx="3"]')];
    const node = nodes[0];
    const nextNode = nodes.find(
      candidate => candidate !== node && candidate.getAttribute('x') === node?.getAttribute('x'),
    );
    expect(node?.getAttribute('x')).toBe('160');
    expect(node?.getAttribute('width')).toBe('7');
    expect(Number(node?.getAttribute('height'))).toBeLessThan(180);
    expect(
      Number(nextNode?.getAttribute('y')) - Number(node?.getAttribute('y')) - Number(node?.getAttribute('height')),
    ).toBeCloseTo(56);
    expect(channelLabel?.getAttribute('x')).toBe(node?.getAttribute('x'));
    const columnXs = [...new Set(nodes.map(rect => Number(rect.getAttribute('x'))))].sort((a, b) => a - b);
    expect(columnXs).toHaveLength(3);
    const nodeWidth = Number(node?.getAttribute('width'));
    expect(Number(regionLabel?.getAttribute('x'))).toBeCloseTo(columnXs[1] + nodeWidth / 2);
    expect(Number(outcomeLabel?.getAttribute('x'))).toBeCloseTo(columnXs[2] + nodeWidth);
    const searchLabel = [...container.querySelectorAll('svg text')].find(element => element.textContent === 'Search');
    expect(searchLabel?.getAttribute('font-size')).toBe('10');
    expect(searchLabel?.getAttribute('text-anchor')).toBe('start');
    expect(searchLabel?.getAttribute('x')).toBe('160');
    expect(Number(searchLabel?.getAttribute('y'))).toBeGreaterThan(Number(channelLabel?.getAttribute('y')) + 16);
    expect(Number(searchLabel?.getAttribute('y'))).toBeLessThan(Number(node?.getAttribute('y')));
    expect(searchLabel?.getAttribute('style')).toBeNull();
    const searchDetails = [...container.querySelectorAll('svg text')].find(
      element => element.textContent === '3 (75%)' && element.getAttribute('x') === '160',
    );
    expect(searchDetails?.getAttribute('text-anchor')).toBe('start');
    expect(Number(searchDetails?.getAttribute('y'))).toBeLessThan(Number(node?.getAttribute('y')) - 4);
    const lostLabel = [...container.querySelectorAll('svg text')].find(element => element.textContent === 'Lost');
    expect(lostLabel?.getAttribute('text-anchor')).toBe('end');
    expect(container.querySelector('svg text[font-size="9.5"]')).not.toBeNull();
  });

  it('shows each node count with its percentage of the column total', async () => {
    render(<Example />);

    expect(await screen.findAllByText('3 (75%)')).toHaveLength(2);
    expect(screen.getAllByText('2 (50%)')).toHaveLength(2);
    expect(screen.getAllByText('1 (25%)')).toHaveLength(2);
  });

  describe('when a later column outweighs the first column', () => {
    it('keeps every node percentage within its own column total', async () => {
      const inflatedData = [
        { channel: 'Search', outcome: 'Won', channelValue: 18, outcomeValue: 23 },
        { channel: 'Search', outcome: 'Lost', channelValue: 18, outcomeValue: 23 },
      ];
      render(
        <Sankey
          data={inflatedData}
          columns={[
            { id: 'channel', label: 'Channel' },
            { id: 'outcome', label: 'Outcome' },
          ]}
          getRecordNodeValue={(record, column) => Number(record[`${column.id}Value`])}
        >
          <SankeyChart />
        </Sankey>,
      );

      expect(await screen.findByLabelText('Search: 18 traces (100%)')).not.toBeNull();
      expect(screen.getByLabelText('Won: 23 traces (50%)')).not.toBeNull();
      expect(screen.getByLabelText('Lost: 23 traces (50%)')).not.toBeNull();
    });
  });

  describe('when the caller provides chart margins', () => {
    it('positions the first node at the requested left margin', async () => {
      const { container } = render(
        <Sankey data={data} columns={columns}>
          <SankeyChart margin={{ top: 40, right: 24, bottom: 12, left: 24 }} />
        </Sankey>,
      );

      await screen.findByText('Search', { selector: 'text' });

      expect(container.querySelector('svg rect[rx="3"]')?.getAttribute('x')).toBe('24');
    });
  });

  it('colors nodes and gradient ribbon endpoints from the chart series tokens', async () => {
    const { container } = render(<Example onCurveClick={() => {}} />);
    const colorMap = buildSankeyColorMap(['Search', 'Referral', 'EU', 'US', 'Won', 'Lost']);

    await screen.findAllByRole('button', { name: 'Select Sankey curve' });

    expect(colorMap.Search).toMatch(/^var\(--chart-[a-z-]+\)$/);
    expect(container.querySelector(`rect[fill="${colorMap.Search}"]`)).not.toBeNull();
    expect(container.querySelector(`stop[stop-color="${colorMap.Search}"]`)).not.toBeNull();
    expect(container.querySelector(`stop[stop-color="${colorMap.EU}"]`)).not.toBeNull();
  });

  describe('when the caller provides column colors', () => {
    it('uses one color for every node and ribbon endpoint in each column', async () => {
      const columnColors: Record<string, string> = {
        channel: 'var(--chart-orange)',
        region: 'var(--chart-green)',
        outcome: 'var(--chart-purple)',
      };
      const { container } = render(
        <Example onCurveClick={() => {}} getColumnColor={column => columnColors[column.id] ?? 'var(--chart-blue)'} />,
      );

      await screen.findAllByRole('button', { name: 'Select Sankey curve' });

      expect(container.querySelectorAll(`rect[fill="${columnColors.channel}"]`)).toHaveLength(2);
      expect(container.querySelectorAll(`rect[fill="${columnColors.region}"]`)).toHaveLength(2);
      expect(container.querySelectorAll(`rect[fill="${columnColors.outcome}"]`)).toHaveLength(2);
      expect(screen.getByText('Channel').getAttribute('fill')).toBe(columnColors.channel);
      expect(screen.getByText('Region').getAttribute('fill')).toBe(columnColors.region);
      expect(screen.getByText('Outcome').getAttribute('fill')).toBe(columnColors.outcome);
      expect(container.querySelector(`stop[stop-color="${columnColors.channel}"]`)).not.toBeNull();
      expect(container.querySelector(`stop[stop-color="${columnColors.region}"]`)).not.toBeNull();
    });
  });

  it('renders closed gradient ribbons without strokes, filters, or glow', async () => {
    const { container } = render(<Example onCurveClick={() => {}} />);
    const curves = await screen.findAllByRole('button', { name: 'Select Sankey curve' });
    const firstCurve = curves[0];

    expect(firstCurve?.getAttribute('d')).toMatch(/^M.+ C.+ L.+ C.+ Z$/);
    expect(firstCurve?.getAttribute('fill')).toBe('url(#sankey-grad-0)');
    expect(firstCurve?.getAttribute('fill-opacity')).toBe('0.32');
    expect(firstCurve?.getAttribute('stroke')).toBe('none');
    expect(firstCurve?.getAttribute('filter')).toBeNull();
    expect(container.querySelector('linearGradient[gradientUnits="userSpaceOnUse"]')).not.toBeNull();
  });

  it('brightens every ribbon with the same source and restores them on leave', async () => {
    render(<Example onCurveClick={() => {}} />);
    const curves = await screen.findAllByRole('button', { name: 'Select Sankey curve' });
    const firstSearchBranch = curves[0];
    const secondSearchBranch = curves[1];
    const referralBranch = curves[2];
    if (!firstSearchBranch || !secondSearchBranch || !referralBranch) {
      throw new Error('Expected Search and Referral branch ribbons');
    }

    fireEvent.mouseEnter(firstSearchBranch);

    expect(firstSearchBranch.getAttribute('fill-opacity')).toBe('0.75');
    expect(secondSearchBranch.getAttribute('fill-opacity')).toBe('0.75');
    expect(referralBranch.getAttribute('fill-opacity')).toBe('0.32');

    fireEvent.mouseLeave(firstSearchBranch);

    expect(firstSearchBranch.getAttribute('fill-opacity')).toBe('0.32');
    expect(secondSearchBranch.getAttribute('fill-opacity')).toBe('0.32');
  });

  it('keeps every connected ribbon bright while hovering a node label', async () => {
    render(<Example onCurveClick={() => {}} />);
    const curves = await screen.findAllByRole('button', { name: 'Select Sankey curve' });
    const searchLabel = screen.getByText('Search', { selector: 'text' });

    fireEvent.mouseEnter(searchLabel);

    expect(curves[0]?.getAttribute('fill-opacity')).toBe('0.75');
    expect(curves[1]?.getAttribute('fill-opacity')).toBe('0.75');
    expect(curves[2]?.getAttribute('fill-opacity')).toBe('0.32');
  });

  it('restores the focused source after the pointer leaves another node', async () => {
    render(<Example onCurveClick={() => {}} />);
    const curves = await screen.findAllByRole('button', { name: 'Select Sankey curve' });
    const searchNode = screen.getByLabelText('Search: 3 traces (75%)');
    const referralNode = screen.getByLabelText('Referral: 1 trace (25%)');

    fireEvent.focus(searchNode);
    fireEvent.mouseEnter(referralNode);
    fireEvent.mouseLeave(referralNode);

    expect(curves[0]?.getAttribute('fill-opacity')).toBe('0.75');
    expect(curves[1]?.getAttribute('fill-opacity')).toBe('0.75');
    expect(curves[2]?.getAttribute('fill-opacity')).toBe('0.32');
  });

  it('lets user-land controls toggle columns and recomputes the rendered flow', async () => {
    render(<Example />);

    fireEvent.click(screen.getByRole('button', { name: 'Hide Region' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hide Outcome' }));

    expect(screen.getByText('Select at least two columns with data to display a flow')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Show Region' })).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Show Region' }));
    await waitFor(() =>
      expect(screen.queryByText('Select at least two columns with data to display a flow')).toBeNull(),
    );
  });

  it('reports the next visible columns from controlled user-land controls', () => {
    const onVisibleColumnIdsChange = vi.fn();
    render(
      <Example
        visibleColumnIds={['channel', 'region', 'outcome']}
        onVisibleColumnIdsChange={onVisibleColumnIdsChange}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Hide Region' }));

    expect(onVisibleColumnIdsChange).toHaveBeenCalledWith(['channel', 'outcome']);
  });

  describe('when node activation is configured', () => {
    it('lifts node identity by mouse and keyboard', async () => {
      const onNodeClick = vi.fn();
      render(<Example onNodeClick={onNodeClick} />);
      const searchNode = await screen.findByRole('button', { name: 'Search: 3 traces (75%)' });

      fireEvent.click(searchNode);
      fireEvent.keyDown(searchNode, { key: 'Enter' });
      fireEvent.keyDown(searchNode, { key: ' ' });

      expect(onNodeClick).toHaveBeenCalledTimes(3);
      expect(onNodeClick).toHaveBeenLastCalledWith({
        column: { id: 'channel', label: 'Channel' },
        value: 'Search',
      });
    });

    it('leaves ineligible nodes noninteractive', async () => {
      const onNodeClick = vi.fn();
      render(<Example onNodeClick={onNodeClick} isNodeClickable={selection => selection.value !== 'Referral'} />);

      await screen.findByLabelText('Referral: 1 trace (25%)');

      expect(screen.queryByRole('button', { name: 'Referral: 1 trace (25%)' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Search: 3 traces (75%)' })).not.toBeNull();
    });
  });

  describe('when node activation is not configured', () => {
    it('does not expose nodes as buttons', async () => {
      render(<Example />);

      await screen.findByLabelText('Search: 3 traces (75%)');

      expect(screen.queryByRole('button', { name: 'Search: 3 traces (75%)' })).toBeNull();
    });
  });

  it('lifts the selected link metadata and contributing records by mouse and keyboard', async () => {
    const onCurveClick = vi.fn();
    render(<Example onCurveClick={onCurveClick} />);

    const curves = await screen.findAllByRole('button', { name: 'Select Sankey curve' });
    fireEvent.click(curves[0]);

    expect(onCurveClick).toHaveBeenCalledWith({
      source: { column: { id: 'channel', label: 'Channel' }, value: 'Search' },
      target: { column: { id: 'region', label: 'Region' }, value: 'EU' },
      records: [data[0], data[1]],
    });

    fireEvent.keyDown(curves[0], { key: 'Enter' });
    await waitFor(() => expect(onCurveClick).toHaveBeenCalledTimes(2));
  });

  it('lets user-land controls reorder columns and recomputes curve metadata', async () => {
    const onCurveClick = vi.fn();
    render(<Example onCurveClick={onCurveClick} />);

    fireEvent.click(screen.getByRole('button', { name: 'Move second column first' }));
    const curves = await screen.findAllByRole('button', { name: 'Select Sankey curve' });
    fireEvent.click(curves[0]);

    expect(onCurveClick).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({ column: { id: 'region', label: 'Region' } }),
        target: expect.objectContaining({ column: { id: 'channel', label: 'Channel' } }),
      }),
    );
  });

  it('reports the next column order from controlled user-land controls', () => {
    const onColumnOrderChange = vi.fn();
    render(<Example columnOrder={['channel', 'region', 'outcome']} onColumnOrderChange={onColumnOrderChange} />);

    fireEvent.click(screen.getByRole('button', { name: 'Move second column first' }));

    expect(onColumnOrderChange).toHaveBeenCalledWith(['region', 'channel', 'outcome']);
  });
});

describe('semantic Sankey colors', () => {
  it('blends links between semantic node colors, including on hover', async () => {
    const { container } = render(
      <Sankey data={data} columns={columns}>
        <SankeyChart
          getNodeColor={({ column }) => (column.id === columns[0].id ? 'var(--chart-blue)' : 'var(--chart-purple)')}
        />
      </Sankey>,
    );
    await waitFor(() => expect(container.querySelector('linearGradient')).not.toBeNull());
    const link = container.querySelector('path[fill="url(#sankey-grad-0)"]');
    if (!link) throw new Error('Missing gradient link');
    const stops = container.querySelectorAll('#sankey-grad-0 stop');
    expect(stops[0]?.getAttribute('stop-color')).toBe('var(--chart-blue)');
    expect(stops[1]?.getAttribute('stop-color')).toBe('var(--chart-purple)');
    expect(link.getAttribute('fill-opacity')).toBe('0.32');
    fireEvent.mouseEnter(link);
    expect(link.getAttribute('fill')).toBe('url(#sankey-grad-0)');
    expect(link.getAttribute('fill-opacity')).toBe('0.75');
  });

  it('preserves link transparency and hover emphasis with semantic tokens', async () => {
    const { container } = render(
      <Sankey data={data} columns={columns}>
        <SankeyChart getNodeColor={() => 'var(--span-agent)'} getLinkColor={() => 'var(--chart-blue)'} />
      </Sankey>,
    );
    await waitFor(() => expect(container.querySelector('rect[fill="var(--span-agent)"]')).not.toBeNull());
    const link = container.querySelector('path[fill="var(--chart-blue)"]');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('fill-opacity')).toBe('0.32');
    if (!link) throw new Error('Missing semantic Sankey link');
    fireEvent.mouseEnter(link);
    expect(link?.getAttribute('fill')).toBe('var(--chart-blue)');
    expect(link?.getAttribute('fill-opacity')).toBe('0.75');
  });
});
