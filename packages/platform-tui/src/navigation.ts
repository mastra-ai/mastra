import { createContext, useContext, useEffect, useRef } from 'react';

export const domains = [
  { id: 'agents', label: 'Agents' },
  { id: 'traces', label: 'Traces' },
  { id: 'infrastructure', label: 'Infrastructure' },
  { id: 'knowledge', label: 'Knowledge' },
  { id: 'memory', label: 'Memory' },
  { id: 'connections', label: 'Connections' },
  { id: 'development', label: 'Development' },
] as const;

export type DomainId = (typeof domains)[number]['id'];

export interface WorkspaceScope {
  environmentId?: string;
  environmentName?: string;
}

export function scopeLabel(scope: WorkspaceScope): string {
  return scope.environmentId ? `Environment: ${scope.environmentName ?? scope.environmentId}` : 'Project-wide';
}

/** How the selected environment applies to a section, so nothing implies a filter it doesn't have. */
export function scopeNote(domain: DomainId, scope: WorkspaceScope): string {
  const environment = scope.environmentName ?? scope.environmentId;
  switch (domain) {
    case 'agents':
      return environment
        ? `Managed agents are project-wide; ${environment} does not filter them.`
        : 'Managed agents are project-wide.';
    case 'traces':
      return environment ? `Traces filtered to ${environment}.` : 'All project traces, including managed agents.';
    case 'infrastructure':
    case 'development':
      return environment
        ? `Environment resources from ${environment}; project resources are always shown.`
        : 'Project resources; choose an environment for environment resources.';
    case 'knowledge':
    case 'memory':
      return 'Hosted instances are project-wide.';
    case 'connections':
      return 'Project, personal and agent-owned connections.';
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

export type KeyKind = 'escape' | 'tab';
type KeyHandler = () => boolean;

/**
 * Escape and Tab go through one router so a single handler decides what they mean: the active
 * screen gets the first chance, and the workspace backtracks only when nothing consumed the key.
 */
export class KeyRouter {
  #handlers: { kind: KeyKind; handler: { current: KeyHandler } }[] = [];

  register(kind: KeyKind, handler: { current: KeyHandler }): () => void {
    const entry = { kind, handler };
    this.#handlers.push(entry);
    return () => {
      this.#handlers = this.#handlers.filter(item => item !== entry);
    };
  }

  dispatch(kind: KeyKind): boolean {
    return this.#handlers.some(entry => entry.kind === kind && entry.handler.current());
  }
}

export const KeyRouterContext = createContext<KeyRouter | undefined>(undefined);

export function useKeyHandler(kind: KeyKind, handler: KeyHandler, active: boolean): void {
  const router = useContext(KeyRouterContext);
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => (active && router ? router.register(kind, latest) : undefined), [router, kind, active]);
}

/** Tracks unsaved input, so leaving a screen that would discard it asks first. */
export class DirtyRegistry {
  #dirty = new Map<string, string>();

  set(id: string, description: string | undefined): void {
    if (description) this.#dirty.set(id, description);
    else this.#dirty.delete(id);
  }

  describe(): string | undefined {
    const items = [...this.#dirty.values()];
    return items.length ? items.join(', ') : undefined;
  }
}

export const DirtyContext = createContext<DirtyRegistry | undefined>(undefined);

export function useDirty(id: string, description: string | undefined): void {
  const registry = useContext(DirtyContext);
  useEffect(() => {
    registry?.set(id, description);
  }, [registry, id, description]);
  useEffect(() => () => registry?.set(id, undefined), [registry, id]);
}

/** Incremented by Ctrl+R; screens reload when it changes. */
export const RefreshContext = createContext(0);

export interface Shell {
  /** Runs `run`, unless that would discard unsaved input; then the same key must be pressed again. */
  guard: (key: string, action: string, run: () => void) => void;
  /** A guarded action is waiting for confirmation; Escape cancels it. */
  confirming: boolean;
}

export const ShellContext = createContext<Shell>({ guard: (_key, _action, run) => run(), confirming: false });
