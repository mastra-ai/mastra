import { ProcessTerminal, TUI } from '@earendil-works/pi-tui';
import type { Component, Terminal } from '@earendil-works/pi-tui';
import type { MastraPlatform } from '@mastra/platform';
import { errorState, footer, header, stateView } from './components/chrome.js';
import type { ViewState } from './components/chrome.js';
import { isKey } from './components/keys.js';
import type { ProjectList } from './components/rail.js';
import type { Env } from './components/screen.js';
import { block, fitLine, paint, withBackground } from './components/style.js';
import { parseSgrMouse } from './mastracode/sgr.js';
import { applyThemeMode } from './mastracode/theme.js';
import { DirtyRegistry } from './navigation.js';
import type { Shell } from './navigation.js';
import { ProjectWorkspace } from './project-workspace.js';
import type { AssistantGatewayOptions } from './screens/assistant.js';
import { themes } from './theme.js';
import type { ThemeName } from './theme.js';

export type { ThemeName } from './theme.js';

export type { AssistantGatewayOptions } from './screens/assistant.js';

export interface WorkstationOptions {
  platform: MastraPlatform;
  resourceId: string;
  projectId?: string;
  /** Color scheme; defaults to dark. Switch at runtime with Ctrl+K. */
  theme?: ThemeName;
  /**
   * How the Workstation section reaches Gateway inference; unset fields use the SDK's environment
   * defaults, and without any key it creates one for itself on the first question (kept in
   * `keyStore` when given).
   */
  assistant?: AssistantGatewayOptions;
}

/** What the app needs from its terminal: its height, a repaint and a way to finish. */
export interface WorkstationHost {
  rows(): number;
  requestRender(): void;
  exit(): void;
}

const minimum = { columns: 70, rows: 18 };

interface ProjectSlot {
  workspace: ProjectWorkspace;
  /** Ctrl+R reaches only the shown project's screens. */
  refreshListeners: Set<() => void>;
}

/**
 * The whole workspace as one pi-tui component. It lists every project in the rail and keeps a
 * workspace per visited project, so switching back finds it as it was. It owns every key: global
 * shortcuts first, then the shown project. Each render fills the terminal exactly, so nothing scrolls.
 */
export class Workstation implements Component {
  #themeName: ThemeName;
  #projects: { id: string; name: string }[] = [];
  #projectsState?: ViewState = { kind: 'loading', message: 'Loading projects…' };
  #projectLoads = 0;
  readonly #projectList: ProjectList;
  readonly #slots = new Map<string, ProjectSlot>();
  #current?: ProjectSlot;
  #confirmation?: { key: string; message: string };
  readonly #dirty = new DirtyRegistry();
  readonly #shell: Shell;
  #tooSmall = false;
  #width = minimum.columns;
  #disposed = false;

  constructor(
    private readonly options: WorkstationOptions,
    private readonly host: WorkstationHost,
  ) {
    this.#themeName = options.theme ?? 'dark';
    applyThemeMode(this.#themeName);
    const app = this;
    this.#projectList = {
      get items() {
        return app.#projects;
      },
      get state() {
        return app.#projectsState;
      },
    };
    this.#shell = {
      get confirming() {
        return Boolean(app.#confirmation);
      },
      guard: (key, action, run) => {
        const unsaved = this.#dirty.describe();
        if (!unsaved || this.#confirmation?.key === key) {
          this.#confirmation = undefined;
          run();
        } else
          this.#confirmation = {
            key,
            message: `${unsaved} will be discarded. Press Ctrl+${key.toUpperCase()} again to ${action}, Esc to stay`,
          };
        this.#syncNotice();
        host.requestRender();
      },
    };
    // A project asked for by ID opens at once; the list names it when it arrives.
    if (options.projectId) this.#open(options.projectId);
    this.#loadProjects();
  }

  #toggleTheme = () => {
    this.#themeName = this.#themeName === 'dark' ? 'light' : 'dark';
    applyThemeMode(this.#themeName);
    this.host.requestRender();
  };

  #loadProjects() {
    const token = ++this.#projectLoads;
    if (!this.#projects.length) this.#projectsState = { kind: 'loading', message: 'Loading projects…' };
    void this.options.platform.projects
      .list()
      .then(projects => {
        if (this.#disposed || token !== this.#projectLoads) return;
        this.#projects = projects.map(project => ({ id: project.id, name: project.name }));
        this.#projectsState = projects.length
          ? undefined
          : { kind: 'empty', message: 'No projects. Create one with mastra studio projects create.' };
        for (const project of this.#projects) {
          const slot = this.#slots.get(project.id);
          if (slot) slot.workspace.projectName = project.name;
        }
        if (!this.#current && this.#projects[0]) this.#open(this.#projects[0].id);
        this.host.requestRender();
      })
      .catch(error => {
        if (this.#disposed || token !== this.#projectLoads) return;
        const state = errorState(error);
        this.#projectsState = this.#projects.length
          ? { ...state, message: `${state.message} · Showing the last loaded list.` }
          : state;
        this.host.requestRender();
      });
  }

  #open(projectId: string) {
    if (this.#current?.workspace.projectId === projectId) return;
    if (this.#current) {
      this.#current.workspace.notice = undefined;
      this.#current.workspace.active = false;
    }
    const slot = this.#slots.get(projectId) ?? this.#createSlot(projectId);
    slot.workspace.active = true;
    this.#current = slot;
    this.#syncNotice();
    this.host.requestRender();
  }

  #createSlot(projectId: string): ProjectSlot {
    const app = this;
    const refreshListeners = new Set<() => void>();
    const name = this.#projects.find(project => project.id === projectId)?.name ?? projectId;
    let workspace: ProjectWorkspace | undefined;
    const env: Env = {
      get theme() {
        return themes[app.#themeName];
      },
      dirty: this.#dirty.scope(projectId, () => workspace?.projectName ?? name),
      shell: this.#shell,
      invalidate: () => this.host.requestRender(),
      onRefresh: listener => {
        refreshListeners.add(listener);
        return () => refreshListeners.delete(listener);
      },
    };
    workspace = new ProjectWorkspace(
      env,
      this.options.platform.getProject(projectId),
      projectId,
      name,
      this.options.resourceId,
      {
        onTheme: this.#toggleTheme,
        onOpenProject: id => this.#open(id),
        projects: () => this.#projectList,
      },
      this.options.assistant,
    );
    const slot = { workspace, refreshListeners };
    this.#slots.set(projectId, slot);
    return slot;
  }

  #syncNotice() {
    if (this.#current) this.#current.workspace.notice = this.#confirmation?.message;
  }

  handleInput(data: string): void {
    const reports = data.match(/\x1b\[<\d+;\d+;\d+[Mm]/g);
    if (reports) {
      if (!this.#tooSmall && !this.#confirmation)
        for (const report of reports) {
          const event = parseSgrMouse(report);
          if (event) this.#current?.workspace.mouse(event, this.#width, this.host.rows());
        }
      this.host.requestRender();
      return;
    }
    if (isKey(data, 'ctrl+q')) this.#shell.guard('q', 'quit', () => this.host.exit());
    else if (isKey(data, 'ctrl+p')) {
      if (!this.#confirmation) this.#current?.workspace.focusProjects();
    } else if (isKey(data, 'ctrl+r')) {
      this.#loadProjects();
      for (const listener of [...(this.#current?.refreshListeners ?? [])]) listener();
    } else if (isKey(data, 'escape') && this.#confirmation) {
      this.#confirmation = undefined;
      this.#syncNotice();
    }
    // Content stays switched off while too small, but keeps its state for when the terminal grows.
    else if (!this.#tooSmall) this.#current?.workspace.handleKey(data);
    this.host.requestRender();
  }

  invalidate(): void {}

  render(width: number): string[] {
    const theme = themes[this.#themeName];
    const rows = this.host.rows();
    this.#width = width;
    this.#tooSmall = width < minimum.columns || rows < minimum.rows;
    let lines: string[];
    if (this.#tooSmall)
      lines = [
        paint(
          `Resize to at least ${minimum.columns}×${minimum.rows} (now ${width}×${rows}). Your place is kept. Ctrl+Q exits.`,
          { color: theme.warning },
        ),
      ];
    else if (this.#current) lines = this.#current.workspace.render(width, rows, true);
    else
      lines = [
        ...header(theme, width, 'Projects'),
        ...block(
          stateView(theme, width - 2, this.#projectsState ?? { kind: 'loading', message: 'Loading projects…' }).map(
            line => ` ${line}`,
          ),
          rows - 3,
        ),
        footer(theme, width, 'Ctrl+R refresh · Ctrl+Q quit'),
      ];
    return block(lines, rows).map(line => {
      const fitted = fitLine(line, width, true);
      return theme.background ? withBackground(fitted, theme.background, width) : fitted;
    });
  }

  dispose(): void {
    this.#disposed = true;
    for (const slot of this.#slots.values()) slot.workspace.dispose();
    this.#slots.clear();
  }
}

/** Runs the workspace on `terminal` until the user quits. Exposed for tests; use `launchWorkstation`. */
export function startWorkstation(
  options: WorkstationOptions,
  terminal: Terminal,
): { done: Promise<void>; stop: () => void; tui: TUI } {
  const tui = new TUI(terminal);
  let finish!: () => void;
  let stopped = false;
  const done = new Promise<void>(resolve => (finish = resolve));
  const stop = () => {
    if (stopped) return;
    stopped = true;
    app.dispose();
    tui.stop();
    finish();
  };
  const app = new Workstation(options, {
    rows: () => terminal.rows,
    requestRender: () => tui.requestRender(),
    exit: stop,
  });
  tui.addChild(app);
  tui.setFocus(app);
  tui.start();
  return { done, stop, tui };
}

export async function launchWorkstation(options: WorkstationOptions): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('Mastra Workstation needs an interactive terminal.');
  const terminal = new ProcessTerminal();
  // Alternate screen, then SGR mouse reporting for presses and the wheel (no motion events).
  process.stdout.write('\x1b[?1049h\x1b[?1000h\x1b[?1006h');
  try {
    await startWorkstation(options, terminal).done;
  } finally {
    process.stdout.write('\x1b[?1006l\x1b[?1000l\x1b[?1049l');
  }
}
