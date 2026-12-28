import type { FactoryCatalogTool, FactoryToolGroup } from '@internal/factory-contract';

/** One tool as the catalog picker shows it. */
export interface CatalogPickerTool {
  id: string;
  label: string;
  description: string | null;
  /** A granted tool no session gets now, such as one removed from code. */
  unavailable?: boolean;
  /** A granted tool the catalog couldn't check, because some tools failed to load. */
  unchecked?: boolean;
}

/** A collapsible group of the catalog picker. */
export interface CatalogPickerGroup {
  key: string;
  label: string;
  tools: CatalogPickerTool[];
}

const GROUP_LABELS: Record<FactoryToolGroup, string> = {
  source_control: 'Source control',
  factory: 'Factory',
  integration: 'Integrations',
  custom: 'Custom tools',
  connect: 'Mastra Connect',
};

const GROUP_ORDER: readonly FactoryToolGroup[] = ['source_control', 'factory', 'integration', 'custom', 'connect'];

/**
 * A Connect connection, which owns the Connect tools whose names start with its integration id, written with `_`
 * for `-` (`google-drive` owns `google_drive_search`).
 */
export interface CatalogConnection {
  integrationId: string;
  name: string;
}

/**
 * The catalog in groups: source control, Factory, custom tools, then Connect tools by the connection their name
 * starts with. A custom tool a connection's name starts with joins that connection's group, as hosts often pass
 * Connect tools through the Factory `tools` option. With `connections` given, a Connect tool no connection owns is
 * left out; without them, Connect tools share one group. Granted ids the catalog doesn't list come last, marked unavailable, so they can still be removed;
 * when the catalog is `partial`, they're marked unchecked instead, since they may be among the tools that failed to load.
 */
export function catalogGroups(
  tools: readonly FactoryCatalogTool[],
  options: { granted?: readonly string[]; connections?: readonly CatalogConnection[]; partial?: boolean } = {},
): CatalogPickerGroup[] {
  const groups: CatalogPickerGroup[] = [];
  // Longest id first, so an id that starts another id can't take its tools.
  const connections = [...(options.connections ?? [])].sort((a, b) => b.integrationId.length - a.integrationId.length);
  const ownerOf = (tool: FactoryCatalogTool) =>
    connections.find(connection => tool.id.startsWith(`${connection.integrationId.replaceAll('-', '_')}_`));
  // Connect and custom tools a connection owns, under that connection's name.
  const byConnection = new Map<string, CatalogPickerGroup>();
  const addToConnection = (owner: CatalogConnection, tool: FactoryCatalogTool) => {
    const key = `connect:${owner.integrationId}`;
    const found = byConnection.get(key) ?? { key, label: owner.name, tools: [] };
    found.tools.push(entry(tool));
    byConnection.set(key, found);
  };
  for (const group of GROUP_ORDER) {
    const members = tools.filter(tool => tool.group === group);
    if (group === 'integration') {
      // One group per Factory integration, such as Linear, under its own name.
      const byIntegration = new Map<string, CatalogPickerGroup>();
      for (const tool of members) {
        const key = `integration:${tool.integrationId ?? ''}`;
        const found = byIntegration.get(key) ?? {
          key,
          label: tool.integrationName ?? tool.integrationId ?? GROUP_LABELS.integration,
          tools: [],
        };
        found.tools.push(entry(tool));
        byIntegration.set(key, found);
      }
      groups.push(...byIntegration.values());
      continue;
    }
    if (group === 'custom') {
      // Custom tools are often a connection's tools passed through the Factory `tools` option; the rest stay here.
      const unowned: CatalogPickerTool[] = [];
      for (const tool of members) {
        const owner = ownerOf(tool);
        if (owner) addToConnection(owner, tool);
        else unowned.push(entry(tool));
      }
      if (unowned.length > 0) groups.push({ key: group, label: GROUP_LABELS[group], tools: unowned });
      continue;
    }
    if (group !== 'connect') {
      if (members.length > 0) groups.push({ key: group, label: GROUP_LABELS[group], tools: members.map(entry) });
      continue;
    }
    const other: CatalogPickerTool[] = [];
    for (const tool of members) {
      const owner = ownerOf(tool);
      if (owner) addToConnection(owner, tool);
      else other.push(entry(tool));
    }
    groups.push(...byConnection.values());
    if (other.length > 0 && !options.connections)
      groups.push({ key: 'connect', label: GROUP_LABELS.connect, tools: other });
  }
  // A granted Connect tool whose connection is gone counts as missing, so the grant still shows.
  const listed = new Set(groups.flatMap(group => group.tools.map(tool => tool.id)));
  const missing = [...new Set(options.granted ?? [])].filter(id => !listed.has(id));
  // A partial catalog (some tools failed to load) can't tell a removed tool from one it couldn't list.
  if (missing.length > 0 && options.partial) {
    groups.push({
      key: 'unchecked',
      label: 'Not checked',
      tools: missing.map(id => ({ id, label: id, description: null, unchecked: true })),
    });
  } else if (missing.length > 0) {
    groups.push({
      key: 'unavailable',
      label: 'Not available',
      tools: missing.map(id => ({ id, label: id, description: null, unavailable: true })),
    });
  }
  return groups;
}

function entry(tool: FactoryCatalogTool): CatalogPickerTool {
  return { id: tool.id, label: tool.label, description: tool.description };
}

/** How many of a group's tools are picked, and the group checkbox's state. */
export function groupSelection(
  group: CatalogPickerGroup,
  selected: readonly string[],
): { count: number; checked: boolean | 'indeterminate' } {
  const count = group.tools.filter(tool => selected.includes(tool.id)).length;
  return { count, checked: count === 0 ? false : count === group.tools.length ? true : 'indeterminate' };
}

/** The selection after the group checkbox is clicked: a fully picked group clears, any other picks all its tools. */
export function toggleGroup(group: CatalogPickerGroup, selected: readonly string[]): string[] {
  const ids = group.tools.map(tool => tool.id);
  if (groupSelection(group, selected).checked === true) return selected.filter(id => !ids.includes(id));
  return [...selected, ...ids.filter(id => !selected.includes(id))];
}

/** A board's phases, with the tools each grants. */
export interface CatalogGrantBoard {
  name: string;
  phases: readonly { name: string; tools?: readonly string[] | null; exitTool?: { id: string } | null }[];
}

/**
 * Where a tool may be called: "Every phase", or the boards and phases that grant it, with the phases it ends, which
 * always call it. A board that grants it nowhere leaves it to every phase.
 */
export function grantSummary(toolId: string, boards: readonly CatalogGrantBoard[]): string {
  const granting = boards.flatMap(board => {
    if (!board.phases.some(phase => phase.tools?.includes(toolId))) return [];
    const phases = board.phases
      .filter(phase => phase.tools?.includes(toolId) || phase.exitTool?.id === toolId)
      .map(phase => phase.name);
    return phases.length > 0 ? [`${board.name} › ${phases.join(', ')}`] : [];
  });
  if (granting.length === 0) return 'Every phase';
  const only = `Only in ${granting.join('; ')}`;
  return granting.length < boards.length ? `${only}. Every phase on other boards.` : only;
}

/** The tool catalog as a host loads it. `problem` says why some tools couldn't be listed. */
export type ToolCatalogState =
  | { status: 'pending' }
  | { status: 'error'; onRetry: () => void }
  | {
      status: 'success';
      tools: readonly FactoryCatalogTool[];
      problem?: string;
      /** The project's live Connect connections; a Connect tool none of them owns isn't shown. */
      connections?: readonly CatalogConnection[];
    };
