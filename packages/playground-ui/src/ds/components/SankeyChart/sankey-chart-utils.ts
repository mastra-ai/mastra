export type SankeyChartRecord = Record<string, unknown>;

export type SankeyChartColumn = {
  id: string;
  label: string;
};

export type SankeyChartNode = {
  id: string;
  name: string;
  label: string;
  column: SankeyChartColumn;
  value: string | number;
  displayValue?: number;
};

export type SankeyChartLink = {
  id: string;
  source: number;
  target: number;
  value: number;
  displayValue: number;
  sourceNode: SankeyChartNode;
  targetNode: SankeyChartNode;
  records: Array<SankeyChartRecord>;
};

export type SankeyChartGraph = {
  nodes: Array<SankeyChartNode>;
  links: Array<SankeyChartLink>;
};

export type FixedSankeyNodeGeometry = {
  x: number;
  centerY: number;
  y: number;
  height: number;
};

export type FixedSankeyLinkGeometry = {
  sourceX: number;
  targetX: number;
  sourceY: number;
  targetY: number;
  sourceWidth: number;
  targetWidth: number;
};

export type FixedSankeyGeometry = {
  nodes: Map<string, FixedSankeyNodeGeometry>;
  links: Map<string, FixedSankeyLinkGeometry>;
};

export type SankeyChartNodeSelection = {
  column: SankeyChartColumn;
  value: string | number;
};

export type SankeyChartCurveSelection = {
  source: {
    column: SankeyChartColumn;
    value: string | number;
  };
  target: {
    column: SankeyChartColumn;
    value: string | number;
  };
  /** The records behind the curve; empty for aggregated links (`Sankey`'s `nodes` and `links`). */
  records: Array<SankeyChartRecord>;
};

const EMPTY_GRAPH: SankeyChartGraph = { nodes: [], links: [] };

export function getSankeyChartValue(value: unknown): string | number | undefined {
  if (typeof value === 'string') {
    const trimmedValue = value.trim();
    return trimmedValue.length > 0 ? trimmedValue : undefined;
  }

  if (typeof value === 'number' && Number.isFinite(value)) return value;

  return undefined;
}

export function reorderSankeyChartColumns(
  columns: Array<SankeyChartColumn>,
  startIndex: number,
  endIndex: number,
): Array<SankeyChartColumn> {
  if (
    startIndex === endIndex ||
    startIndex < 0 ||
    endIndex < 0 ||
    startIndex >= columns.length ||
    endIndex >= columns.length
  ) {
    return columns;
  }

  const reorderedColumns = [...columns];
  const [movedColumn] = reorderedColumns.splice(startIndex, 1);
  if (!movedColumn) return columns;
  reorderedColumns.splice(endIndex, 0, movedColumn);
  return reorderedColumns;
}

export function buildSankeyChartGraph(
  data: Array<SankeyChartRecord>,
  columns: Array<SankeyChartColumn>,
  getRecordWeight: (record: SankeyChartRecord) => number = () => 1,
  getRecordNodeId?: (record: SankeyChartRecord, column: SankeyChartColumn) => string,
  getRecordNodeLabel?: (record: SankeyChartRecord, column: SankeyChartColumn) => string,
  getRecordNodeValue?: (record: SankeyChartRecord, column: SankeyChartColumn) => number,
  getRecordLayoutWeight?: (record: SankeyChartRecord) => number,
): SankeyChartGraph {
  if (columns.length < 2 || data.length === 0) return EMPTY_GRAPH;

  const nodes: Array<SankeyChartNode> = [];
  const nodeIndexes = new Map<string, number>();
  const linksById = new Map<string, SankeyChartLink>();

  const getNode = (
    column: SankeyChartColumn,
    value: string | number,
    label: string,
    displayValue: number | undefined,
  ): { node: SankeyChartNode; index: number } => {
    const id = createNodeId(column.id, value);
    const existingIndex = nodeIndexes.get(id);
    const existingNode = existingIndex === undefined ? undefined : nodes[existingIndex];
    if (existingIndex !== undefined && existingNode) return { node: existingNode, index: existingIndex };

    const node: SankeyChartNode = { id, name: String(value), label, column, value, displayValue };
    const index = nodes.length;
    nodes.push(node);
    nodeIndexes.set(id, index);
    return { node, index };
  };

  for (let columnIndex = 0; columnIndex < columns.length - 1; columnIndex += 1) {
    const sourceColumn = columns[columnIndex];
    const targetColumn = columns[columnIndex + 1];
    if (!sourceColumn || !targetColumn) continue;

    for (const record of data) {
      const displayWeight = getRecordWeight(record);
      const layoutWeight = getRecordLayoutWeight?.(record) ?? displayWeight;
      if (!Number.isFinite(displayWeight) || displayWeight < 0 || !Number.isFinite(layoutWeight) || layoutWeight < 0) {
        continue;
      }

      const sourceRecordValue = getSankeyChartValue(record[sourceColumn.id]);
      const targetRecordValue = getSankeyChartValue(record[targetColumn.id]);
      if (sourceRecordValue === undefined || targetRecordValue === undefined) continue;

      const sourceValue = getRecordNodeId
        ? getSankeyChartValue(getRecordNodeId(record, sourceColumn))
        : sourceRecordValue;
      const targetValue = getRecordNodeId
        ? getSankeyChartValue(getRecordNodeId(record, targetColumn))
        : targetRecordValue;
      if (sourceValue === undefined || targetValue === undefined) continue;

      const sourceLabel = getRecordNodeLabel?.(record, sourceColumn) ?? String(sourceRecordValue);
      const targetLabel = getRecordNodeLabel?.(record, targetColumn) ?? String(targetRecordValue);
      const sourceDisplayValue = getRecordNodeValue?.(record, sourceColumn);
      const targetDisplayValue = getRecordNodeValue?.(record, targetColumn);
      const source = getNode(
        sourceColumn,
        sourceValue,
        sourceLabel,
        sourceDisplayValue !== undefined && Number.isFinite(sourceDisplayValue) && sourceDisplayValue >= 0
          ? sourceDisplayValue
          : undefined,
      );
      const target = getNode(
        targetColumn,
        targetValue,
        targetLabel,
        targetDisplayValue !== undefined && Number.isFinite(targetDisplayValue) && targetDisplayValue >= 0
          ? targetDisplayValue
          : undefined,
      );
      const id = `${source.node.id}->${target.node.id}`;
      const existingLink = linksById.get(id);

      if (existingLink) {
        existingLink.value += layoutWeight;
        existingLink.displayValue += displayWeight;
        existingLink.records.push(record);
      } else {
        linksById.set(id, {
          id,
          source: source.index,
          target: target.index,
          value: layoutWeight,
          displayValue: displayWeight,
          sourceNode: source.node,
          targetNode: target.node,
          records: [record],
        });
      }
    }
  }

  return { nodes, links: [...linksById.values()] };
}

/** A node of an aggregated flow: one value in one column, e.g. a theme in a stage. */
export type SankeyFlowNode = {
  id: string;
  columnId: string;
  /** Shown on the node; defaults to `id`. */
  label?: string;
  /** The node's own total, when it differs from the links touching it (e.g. traces that stop here). */
  value?: number;
};

/** An aggregated link between two nodes, by node id: how many records go from `source` to `target`. */
export type SankeyFlowLink = {
  source: string;
  target: string;
  value: number;
};

/**
 * The graph from pre-counted links instead of one record per trace. Like record data, links only
 * join neighbouring columns in the current order: a link between columns that hiding or reordering
 * pulled apart isn't drawn, and nodes without a drawn link are left out.
 */
export function buildSankeyChartGraphFromLinks(
  flowNodes: Array<SankeyFlowNode>,
  flowLinks: Array<SankeyFlowLink>,
  columns: Array<SankeyChartColumn>,
): SankeyChartGraph {
  if (columns.length < 2 || flowLinks.length === 0) return EMPTY_GRAPH;

  const columnIndexes = new Map(columns.map((column, index) => [column.id, index]));
  const flowNodesById = new Map(flowNodes.map(node => [node.id, node]));
  const nodes: Array<SankeyChartNode> = [];
  const nodeIndexes = new Map<string, number>();
  const linksById = new Map<string, SankeyChartLink>();

  // Links between neighbouring columns, with their nodes.
  const drawnLinks = flowLinks.flatMap(flowLink => {
    if (!Number.isFinite(flowLink.value) || flowLink.value <= 0) return [];
    const source = flowNodesById.get(flowLink.source);
    const target = flowNodesById.get(flowLink.target);
    const sourceColumnIndex = source ? columnIndexes.get(source.columnId) : undefined;
    const targetColumnIndex = target ? columnIndexes.get(target.columnId) : undefined;
    if (!source || !target || sourceColumnIndex === undefined || targetColumnIndex !== sourceColumnIndex + 1) {
      return [];
    }
    return [{ source, target, value: flowLink.value }];
  });
  const drawnNodeIds = new Set(drawnLinks.flatMap(link => [link.source.id, link.target.id]));

  // Nodes column by column, in the order they were given within a column.
  const orderedFlowNodes = flowNodes
    .filter(node => drawnNodeIds.has(node.id))
    .toSorted((left, right) => (columnIndexes.get(left.columnId) ?? 0) - (columnIndexes.get(right.columnId) ?? 0));
  for (const flowNode of orderedFlowNodes) {
    if (nodeIndexes.has(flowNode.id)) continue;
    const column = columns[columnIndexes.get(flowNode.columnId) ?? -1];
    if (!column) continue;
    const displayValue =
      flowNode.value !== undefined && Number.isFinite(flowNode.value) && flowNode.value >= 0
        ? flowNode.value
        : undefined;
    nodeIndexes.set(flowNode.id, nodes.length);
    nodes.push({
      id: createNodeId(column.id, flowNode.id),
      name: flowNode.id,
      label: flowNode.label ?? flowNode.id,
      column,
      value: flowNode.id,
      displayValue,
    });
  }

  for (const drawnLink of drawnLinks) {
    const sourceIndex = nodeIndexes.get(drawnLink.source.id);
    const targetIndex = nodeIndexes.get(drawnLink.target.id);
    const sourceNode = sourceIndex === undefined ? undefined : nodes[sourceIndex];
    const targetNode = targetIndex === undefined ? undefined : nodes[targetIndex];
    if (sourceIndex === undefined || targetIndex === undefined || !sourceNode || !targetNode) continue;
    const id = `${sourceNode.id}->${targetNode.id}`;
    const existingLink = linksById.get(id);
    if (existingLink) {
      existingLink.value += drawnLink.value;
      existingLink.displayValue += drawnLink.value;
      continue;
    }
    linksById.set(id, {
      id,
      source: sourceIndex,
      target: targetIndex,
      value: drawnLink.value,
      displayValue: drawnLink.value,
      sourceNode,
      targetNode,
      records: [],
    });
  }

  return { nodes, links: [...linksById.values()] };
}

export const SANKEY_NODE_WIDTH = 7;

// mono faces we ship advance at ~0.6em — 0.62 biases toward truncating early
const LABEL_CHARACTER_WIDTH_RATIO = 0.62;
const LABEL_GUTTER = 16;
const LABEL_ELLIPSIS = '…';

export type SankeyLabelWidths = {
  centered: number;
  edge: number;
};

export function getSankeyLabelWidths({
  chartWidth,
  columnCount,
  marginLeft,
  marginRight,
}: {
  chartWidth: number;
  columnCount: number;
  marginLeft: number;
  marginRight: number;
}): SankeyLabelWidths {
  if (chartWidth <= 0 || columnCount < 2) {
    return { centered: Number.POSITIVE_INFINITY, edge: Number.POSITIVE_INFINITY };
  }

  const columnPitch = (chartWidth - marginLeft - marginRight - SANKEY_NODE_WIDTH) / (columnCount - 1);
  const centered = Math.max(0, columnPitch - LABEL_GUTTER);
  // edge columns anchor at start/end, so their label spreads toward one neighbour instead of two
  const edge = Math.max(0, columnPitch + SANKEY_NODE_WIDTH / 2 - LABEL_GUTTER - centered / 2);

  return { centered, edge };
}

export function truncateSankeyLabel(
  label: string,
  {
    fontSize,
    maxWidth,
    maxCharacters = Number.POSITIVE_INFINITY,
  }: { fontSize: number; maxWidth: number; maxCharacters?: number },
): string {
  const widthLimit = Number.isFinite(maxWidth)
    ? Math.floor(maxWidth / (fontSize * LABEL_CHARACTER_WIDTH_RATIO))
    : Number.POSITIVE_INFINITY;
  const limit = Math.min(widthLimit, maxCharacters);

  if (label.length <= limit) return label;
  if (limit <= 1) return LABEL_ELLIPSIS;

  return `${label.slice(0, limit - 1).trimEnd()}${LABEL_ELLIPSIS}`;
}

export function buildFixedSankeyGeometry(
  graph: SankeyChartGraph,
  {
    top,
    bottom,
    left,
    right,
    nodePadding,
  }: { top: number; bottom: number; left: number; right: number; nodePadding: number },
): FixedSankeyGeometry {
  const nodes = new Map<string, FixedSankeyNodeGeometry>();
  const nodesByColumn = new Map<string, SankeyChartNode[]>();
  const currentNodeWeights = getSankeyChartCurrentNodeWeights(graph);

  for (const node of graph.nodes) {
    const columnNodes = nodesByColumn.get(node.column.id) ?? [];
    columnNodes.push(node);
    nodesByColumn.set(node.column.id, columnNodes);
  }

  const columns = [...nodesByColumn.values()];
  const slotHeights = columns.map(columnNodes =>
    Math.max(0, (bottom - top - nodePadding * Math.max(0, columnNodes.length - 1)) / columnNodes.length),
  );
  const maximumNodeHeight = Math.min(...slotHeights) * 0.6;

  columns.forEach((columnNodes, columnIndex) => {
    const slotHeight = slotHeights[columnIndex] ?? 0;
    const columnTotal = columnNodes.reduce(
      (total, node) => total + (node.displayValue ?? currentNodeWeights.get(node.id) ?? 0),
      0,
    );
    const x = columns.length > 1 ? left + ((right - left) * columnIndex) / (columns.length - 1) : left;

    columnNodes.forEach((node, index) => {
      const value = node.displayValue ?? currentNodeWeights.get(node.id) ?? 0;
      const centerY = top + index * (slotHeight + nodePadding) + slotHeight / 2;
      const height = columnTotal > 0 ? maximumNodeHeight * (value / columnTotal) : 0;
      nodes.set(node.id, { x, centerY, y: centerY - height / 2, height });
    });
  });

  const links = new Map<string, FixedSankeyLinkGeometry>();
  const outgoingTotals = new Map<string, number>();
  const incomingTotals = new Map<string, number>();
  for (const link of graph.links) {
    outgoingTotals.set(link.sourceNode.id, (outgoingTotals.get(link.sourceNode.id) ?? 0) + link.displayValue);
    incomingTotals.set(link.targetNode.id, (incomingTotals.get(link.targetNode.id) ?? 0) + link.displayValue);
  }
  const sourceOffsets = new Map([...nodes].map(([id, geometry]) => [id, geometry.y]));
  const targetOffsets = new Map([...nodes].map(([id, geometry]) => [id, geometry.y]));

  for (const link of graph.links) {
    const sourceGeometry = nodes.get(link.sourceNode.id);
    const targetGeometry = nodes.get(link.targetNode.id);
    if (!sourceGeometry || !targetGeometry) continue;
    const sourceTotal = outgoingTotals.get(link.sourceNode.id) ?? 0;
    const targetTotal = incomingTotals.get(link.targetNode.id) ?? 0;
    const sourceWidth = sourceTotal > 0 ? sourceGeometry.height * (link.displayValue / sourceTotal) : 0;
    const targetWidth = targetTotal > 0 ? targetGeometry.height * (link.displayValue / targetTotal) : 0;
    const sourceOffset = sourceOffsets.get(link.sourceNode.id) ?? sourceGeometry.y;
    const targetOffset = targetOffsets.get(link.targetNode.id) ?? targetGeometry.y;
    links.set(link.id, {
      // ribbons anchor to their own nodes' columns: depth-based layouts (like
      // the underlying recharts sankey) would otherwise stretch links of a
      // disconnected graph across the full chart width
      sourceX: sourceGeometry.x + SANKEY_NODE_WIDTH,
      targetX: targetGeometry.x,
      sourceY: sourceOffset + sourceWidth / 2,
      targetY: targetOffset + targetWidth / 2,
      sourceWidth,
      targetWidth,
    });
    sourceOffsets.set(link.sourceNode.id, sourceOffset + sourceWidth);
    targetOffsets.set(link.targetNode.id, targetOffset + targetWidth);
  }

  return { nodes, links };
}

export function getSankeyChartNodeWeights(graph: SankeyChartGraph): Map<string, number> {
  const incomingWeights = new Map<string, number>();
  const outgoingWeights = new Map<string, number>();

  for (const link of graph.links) {
    outgoingWeights.set(link.sourceNode.id, (outgoingWeights.get(link.sourceNode.id) ?? 0) + link.value);
    incomingWeights.set(link.targetNode.id, (incomingWeights.get(link.targetNode.id) ?? 0) + link.value);
  }

  return new Map(
    graph.nodes.map(node => [node.id, Math.max(incomingWeights.get(node.id) ?? 0, outgoingWeights.get(node.id) ?? 0)]),
  );
}

function getSankeyChartCurrentNodeWeights(graph: SankeyChartGraph): Map<string, number> {
  const incomingWeights = new Map<string, number>();
  const outgoingWeights = new Map<string, number>();

  for (const link of graph.links) {
    outgoingWeights.set(link.sourceNode.id, (outgoingWeights.get(link.sourceNode.id) ?? 0) + link.displayValue);
    incomingWeights.set(link.targetNode.id, (incomingWeights.get(link.targetNode.id) ?? 0) + link.displayValue);
  }

  return new Map(
    graph.nodes.map(node => [node.id, Math.max(incomingWeights.get(node.id) ?? 0, outgoingWeights.get(node.id) ?? 0)]),
  );
}

export function getSankeyChartCurveSelection(link: SankeyChartLink): SankeyChartCurveSelection {
  return {
    source: { column: link.sourceNode.column, value: link.sourceNode.value },
    target: { column: link.targetNode.column, value: link.targetNode.value },
    records: link.records,
  };
}

export function getSankeyChartNodeSelection(node: SankeyChartNode): SankeyChartNodeSelection {
  return { column: node.column, value: node.value };
}

function createNodeId(columnId: string, value: string | number) {
  return JSON.stringify([columnId, typeof value, value]);
}
