import { createContext, useContext, useState } from 'react';
import type { ReactNode } from 'react';
import { buildSankeyChartGraph, buildSankeyChartGraphFromLinks, reorderSankeyChartColumns } from './sankey-chart-utils';
import type {
  SankeyChartColumn,
  SankeyChartGraph,
  SankeyChartRecord,
  SankeyFlowLink,
  SankeyFlowNode,
} from './sankey-chart-utils';
import { buildSankeyColorMap } from './sankeyColor';

type SankeySharedProps = {
  columns: Array<SankeyChartColumn>;
  children: ReactNode;
  columnOrder?: Array<string>;
  onColumnOrderChange?: (columnOrder: Array<string>) => void;
  visibleColumnIds?: Array<string>;
  onVisibleColumnIdsChange?: (columnIds: Array<string>) => void;
  getColumnColor?: (column: SankeyChartColumn) => string;
};

/** One record per trace, with a value per column; the chart counts the links. */
type SankeyRecordProps = SankeySharedProps & {
  data: Array<SankeyChartRecord>;
  nodes?: never;
  links?: never;
  getRecordWeight?: (record: SankeyChartRecord) => number;
  getRecordLayoutWeight?: (record: SankeyChartRecord) => number;
  getRecordNodeId?: (record: SankeyChartRecord, column: SankeyChartColumn) => string;
  getRecordNodeLabel?: (record: SankeyChartRecord, column: SankeyChartColumn) => string;
  getRecordNodeValue?: (record: SankeyChartRecord, column: SankeyChartColumn) => number;
};

/** Links already counted (source node, target node, value), with each node's column. */
type SankeyFlowProps = SankeySharedProps & {
  nodes: Array<SankeyFlowNode>;
  links: Array<SankeyFlowLink>;
  data?: never;
};

export type SankeyProps = SankeyRecordProps | SankeyFlowProps;

export type SankeyControlColumn = SankeyChartColumn & {
  visible: boolean;
};

export type SankeyControls = {
  columns: Array<SankeyControlColumn>;
  toggleColumn: (columnId: string) => void;
  reorderColumns: (sourceIndex: number, destinationIndex: number) => void;
};

type SankeyRenderContext = {
  graph: SankeyChartGraph;
  enabledColumns: Array<SankeyChartColumn>;
  colorMap: Record<string, string>;
  usesFixedGeometry: boolean;
  align: 'left' | 'justify';
};

const SankeyControlsContext = createContext<SankeyControls | undefined>(undefined);
const SankeyRenderContext = createContext<SankeyRenderContext | undefined>(undefined);

export function Sankey(props: SankeyProps) {
  const {
    columns,
    children,
    columnOrder,
    onColumnOrderChange,
    visibleColumnIds,
    onVisibleColumnIdsChange,
    getColumnColor,
  } = props;
  const columnIds = columns.map(column => column.id);
  const [internalOrder, setInternalOrder] = useState(columnIds);
  const [internalVisibleIds, setInternalVisibleIds] = useState(columnIds);
  const orderedColumns = orderColumns(columns, columnOrder ?? internalOrder);
  const visibleIds = new Set(visibleColumnIds ?? internalVisibleIds);
  const enabledColumns = orderedColumns.filter(column => visibleIds.has(column.id));
  const graph = buildGraph(props, enabledColumns);
  const usesFixedGeometry =
    props.nodes === undefined ? props.getRecordLayoutWeight !== undefined : startsMidFlow(graph, enabledColumns);
  // Counted links can end mid-flow: left alignment keeps a node that ends early in its own column.
  const align = props.nodes === undefined ? 'justify' : 'left';
  const defaultColorMap = buildSankeyColorMap(graph.nodes.map(node => String(node.value)));
  const colorMap = Object.fromEntries(
    graph.nodes.map(node => [
      String(node.value),
      getColumnColor?.(node.column) ?? defaultColorMap[String(node.value)] ?? 'var(--chart-blue)',
    ]),
  );

  const setVisibleColumns = (nextIds: Array<string>) => {
    if (visibleColumnIds === undefined) setInternalVisibleIds(nextIds);
    onVisibleColumnIdsChange?.(nextIds);
  };

  const setColumnOrder = (nextOrder: Array<string>) => {
    if (columnOrder === undefined) setInternalOrder(nextOrder);
    onColumnOrderChange?.(nextOrder);
  };

  const toggleColumn = (columnId: string) => {
    const nextIds = visibleIds.has(columnId)
      ? orderedColumns.filter(column => visibleIds.has(column.id) && column.id !== columnId).map(column => column.id)
      : orderedColumns.filter(column => visibleIds.has(column.id) || column.id === columnId).map(column => column.id);
    setVisibleColumns(nextIds);
  };

  const reorderColumns = (sourceIndex: number, destinationIndex: number) => {
    const reorderedEnabled = reorderSankeyChartColumns(enabledColumns, sourceIndex, destinationIndex);
    const enabledIterator = reorderedEnabled[Symbol.iterator]();
    const nextColumns = orderedColumns.map(column =>
      visibleIds.has(column.id) ? (enabledIterator.next().value ?? column) : column,
    );
    setColumnOrder(nextColumns.map(column => column.id));
  };

  const controlColumns = orderedColumns.map(column => ({ ...column, visible: visibleIds.has(column.id) }));

  return (
    <SankeyControlsContext.Provider value={{ columns: controlColumns, toggleColumn, reorderColumns }}>
      <SankeyRenderContext.Provider value={{ graph, enabledColumns, colorMap, usesFixedGeometry, align }}>
        {children}
      </SankeyRenderContext.Provider>
    </SankeyControlsContext.Provider>
  );
}

// Context providers and their hooks intentionally share this module.
// eslint-disable-next-line react-refresh/only-export-components
export function useSankey() {
  const context = useContext(SankeyControlsContext);
  if (!context) throw new Error('useSankey must be used within Sankey');
  return context;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useSankeyRenderContext() {
  const context = useContext(SankeyRenderContext);
  if (!context) throw new Error('SankeyChart must be used within Sankey');
  return context;
}

function buildGraph(props: SankeyProps, enabledColumns: Array<SankeyChartColumn>) {
  if (props.nodes) return buildSankeyChartGraphFromLinks(props.nodes, props.links, enabledColumns);
  return buildSankeyChartGraph(
    props.data,
    enabledColumns,
    props.getRecordWeight,
    props.getRecordNodeId,
    props.getRecordNodeLabel,
    props.getRecordNodeValue,
    props.getRecordLayoutWeight,
  );
}

/**
 * Whether a flow has a node with no incoming link past the first column. The layout places such a
 * node in the first column, so the chart lays nodes out by their own columns instead.
 */
function startsMidFlow(graph: SankeyChartGraph, columns: Array<SankeyChartColumn>) {
  const firstColumnId = columns[0]?.id;
  const targets = new Set(graph.links.map(link => link.targetNode.id));
  return graph.nodes.some(node => node.column.id !== firstColumnId && !targets.has(node.id));
}

function orderColumns(columns: Array<SankeyChartColumn>, order: Array<string>) {
  const positions = new Map(order.map((id, index) => [id, index]));
  return [...columns].sort(
    (left, right) => (positions.get(left.id) ?? columns.length) - (positions.get(right.id) ?? columns.length),
  );
}
