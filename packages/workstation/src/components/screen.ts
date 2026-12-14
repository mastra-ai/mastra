import type { DirtyMarks, Shell } from '../navigation.js';
import type { Theme } from '../theme.js';

/** What every screen can reach: the theme, a render request, unsaved-input tracking and refresh. */
export interface Env {
  readonly theme: Theme;
  readonly dirty: DirtyMarks;
  readonly shell: Shell;
  /** Schedules a repaint; cheap to call often. */
  invalidate(): void;
  /** Called on Ctrl+R; returns an unsubscribe function. */
  onRefresh(listener: () => void): () => void;
}

/** A rectangular piece of the screen. Rendering returns at most `height` lines of at most `width` columns. */
export interface View {
  render(width: number, height: number, focused: boolean): string[];
  /** Returns true when the key was consumed; unconsumed Escape and Tab let the parent backtrack. */
  handleKey(data: string): boolean;
  /** A left click at a 0-based row/column of the view's last render. True when it landed on something. */
  click?(row: number, col: number): boolean;
  /** The mouse wheel turned over the view's last render: -1 up, 1 down. */
  wheel?(direction: 1 | -1, row: number, col: number): boolean;
  dispose(): void;
}

type Cleanup = (() => void) | void;

/**
 * Base for stateful screens. State lives in fields; `changed()` re-runs the declared effects whose
 * dependencies changed (like React effects, compared by identity) and repaints. Effects return a
 * cleanup that runs before the next run and on dispose, which is where requests are aborted.
 */
export abstract class Screen implements View {
  #effects = new Map<string, { deps: readonly unknown[]; cleanup: Cleanup }>();
  #syncing = false;
  #pending = false;
  #disposed = false;
  #unsubscribe: () => void;
  /** Bumped by Ctrl+R; use it as an effect dependency to reload. */
  protected refreshes = 0;

  /** Subclasses call `this.changed()` at the end of their constructor to start their effects. */
  constructor(protected readonly env: Env) {
    this.#unsubscribe = env.onRefresh(() => {
      this.onRefresh();
      this.changed();
    });
  }

  abstract render(width: number, height: number, focused: boolean): string[];
  abstract handleKey(data: string): boolean;

  /** Ctrl+R; by default bumps `refreshes`. */
  protected onRefresh(): void {
    this.refreshes++;
  }

  /** Declares the screen's effects; called after every change. */
  protected effects(): void {}

  protected get disposed(): boolean {
    return this.#disposed;
  }

  protected effect(id: string, deps: readonly unknown[], run: () => Cleanup): void {
    const previous = this.#effects.get(id);
    if (previous && previous.deps.length === deps.length && previous.deps.every((dep, index) => dep === deps[index]))
      return;
    if (previous?.cleanup) previous.cleanup();
    this.#effects.set(id, { deps, cleanup: undefined });
    const cleanup = run();
    const entry = this.#effects.get(id);
    if (entry) entry.cleanup = cleanup;
  }

  /** Call after mutating state. Safe to call from inside effects and async callbacks. */
  protected changed(): void {
    if (this.#disposed) return;
    if (this.#syncing) {
      this.#pending = true;
      return;
    }
    this.#syncing = true;
    try {
      let rounds = 0;
      do {
        this.#pending = false;
        this.effects();
      } while (this.#pending && ++rounds < 20);
    } finally {
      this.#syncing = false;
    }
    this.env.invalidate();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#unsubscribe();
    for (const entry of this.#effects.values()) if (entry.cleanup) entry.cleanup();
    this.#effects.clear();
  }
}
