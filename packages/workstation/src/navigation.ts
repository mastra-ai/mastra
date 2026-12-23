export const domains = [
  { id: 'agents', label: 'Agents' },
  { id: 'traces', label: 'Traces' },
  { id: 'infrastructure', label: 'Infrastructure' },
  { id: 'knowledge', label: 'Knowledge' },
  { id: 'memory', label: 'Memory' },
  { id: 'connections', label: 'Connect' },
  { id: 'development', label: 'Datasets' },
  { id: 'mastra-code', label: 'Mastra Code' },
] as const;

export type DomainId = (typeof domains)[number]['id'];

/** An infrastructure category a rail entry preselects. */
export type InfrastructureCategory =
  | 'environments'
  | 'deploys'
  | 'databases'
  | 'filesystems'
  | 'sandboxes'
  | 'browsers';

/** Which list the Traces section opens on: traces, the project's logs, or its scores. */
export type ObservabilityView = 'traces' | 'logs' | 'scores';

/**
 * The sidebar, grouped and named like the Platform app's project sidebar: Agents, then
 * Observability, Evaluation and Infrastructure groups. Entries that share the Infrastructure
 * section open it on their category; entries that share Traces open it on their view.
 */
export interface RailEntry {
  domain: DomainId;
  label: string;
  /** A muted group heading rendered above this entry. */
  group?: string;
  category?: InfrastructureCategory;
  view?: ObservabilityView;
}

export const railEntries: readonly RailEntry[] = [
  { domain: 'mastra-code', label: 'Mastra Code' },
  { domain: 'agents', label: 'Agents' },
  { domain: 'traces', label: 'Traces', group: 'Observability', view: 'traces' },
  { domain: 'traces', label: 'Logs', view: 'logs' },
  { domain: 'development', label: 'Datasets', group: 'Evaluation' },
  { domain: 'traces', label: 'Scores', view: 'scores' },
  { domain: 'infrastructure', label: 'Deploys', group: 'Infrastructure', category: 'deploys' },
  { domain: 'memory', label: 'Memory' },
  { domain: 'knowledge', label: 'Knowledge' },
  { domain: 'connections', label: 'Connect' },
  { domain: 'infrastructure', label: 'File systems', category: 'filesystems' },
  { domain: 'infrastructure', label: 'Sandboxes', category: 'sandboxes' },
  { domain: 'infrastructure', label: 'Browsers', category: 'browsers' },
  { domain: 'infrastructure', label: 'Databases', category: 'databases' },
  { domain: 'infrastructure', label: 'Environments', category: 'environments' },
];

export interface WorkspaceScope {
  environmentId?: string;
  environmentName?: string;
}

export function scopeLabel(scope: WorkspaceScope): string {
  return scope.environmentId ? `Environment: ${scope.environmentName ?? scope.environmentId}` : 'Project-wide';
}

/** How the selected environment applies to a section, so nothing implies a filter it doesn't have. */
/** `tab` is the Agents section's open tab. */
export function scopeNote(domain: DomainId, scope: WorkspaceScope, tab?: 'list' | 'fleet'): string {
  const environment = scope.environmentName ?? scope.environmentId;
  switch (domain) {
    case 'agents':
      if (tab === 'fleet')
        return 'Managed agents are project-wide; requests and activity come from your threads with them.';
      return environment
        ? `Managed agents are project-wide; ${environment} does not filter them.`
        : 'Managed agents are project-wide.';
    case 'traces':
      return environment
        ? `Traces, logs and scores filtered to ${environment}.`
        : 'All project traces, logs and scores, including managed agents.';
    case 'development':
      return 'Datasets and experiments are project-wide.';
    case 'infrastructure':
      return environment
        ? `Environment resources from ${environment}; project resources are always shown.`
        : 'Project resources only.';
    case 'knowledge':
      return environment
        ? `Knowledge instances are project-wide; ${environment} does not filter them.`
        : 'Knowledge instances are project-wide.';
    case 'memory':
      return environment
        ? `Memory instances are listed project-wide with their environment; ${environment} does not filter them.`
        : 'Memory instances are listed project-wide with their environment.';
    case 'connections':
      return 'Project, personal and agent-owned; environments do not filter them.';
    case 'mastra-code':
      return 'Mastra Code on this machine, with this project’s Platform tools.';
  }
}

/** A conversation's request to see its trace. `id` changes on every request, so asking again re-opens it. */
export interface TraceLink {
  id: number;
  threadId: string;
  /** Known when the run reported one; looked up directly, never substituted. */
  traceId?: string;
  /** The conversation's latest run, looked up exactly when there is no trace ID. */
  runId?: string;
}

/** A conversation's request to see the memory it is kept in. `id` changes on every request. */
export interface MemoryLink {
  id: number;
  agentId: string;
  agentName: string;
  threadId: string;
  resourceId: string;
}

/** Where a screen marks unsaved input; `undefined` clears the mark. */
export interface DirtyMarks {
  set(id: string, description: string | undefined): void;
}

/** Tracks unsaved input, so leaving a screen that would discard it asks first. */
export class DirtyRegistry implements DirtyMarks {
  #dirty = new Map<string, string>();

  set(id: string, description: string | undefined): void {
    if (description) this.#dirty.set(id, description);
    else this.#dirty.delete(id);
  }

  /** Marks kept apart per project, so two projects' agents with one ID can't clear each other's. */
  scope(key: string, name: () => string): DirtyMarks {
    return {
      set: (id, description) => this.set(`${key}\u0000${id}`, description && `${description} in ${name()}`),
    };
  }

  describe(): string | undefined {
    const items = [...this.#dirty.values()];
    return items.length ? items.join(', ') : undefined;
  }

  /** Dropped along with the workspaces that held the drafts, when an organization switch discards them. */
  clear(): void {
    this.#dirty.clear();
  }
}

export interface Shell {
  /** Runs `run`, unless that would discard unsaved input; then the same key must be pressed again. */
  guard: (key: string, action: string, run: () => void) => void;
  /** A guarded action is waiting for confirmation; Escape cancels it. */
  readonly confirming: boolean;
}
