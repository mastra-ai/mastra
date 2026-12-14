import { ProcessTerminal, TUI } from '@earendil-works/pi-tui';
import type { Component, Terminal } from '@earendil-works/pi-tui';
import type { MastraPlatform, MastraProject } from '@mastra/platform';
import { footer, header } from './components/chrome.js';
import { isKey } from './components/keys.js';
import type { Env, View } from './components/screen.js';
import { block, fitLine, paint, withBackground } from './components/style.js';
import { applyThemeMode } from './mastracode/theme.js';
import { DirtyRegistry } from './navigation.js';
import type { Shell } from './navigation.js';
import { ProjectWorkspace } from './project-workspace.js';
import { Projects } from './projects.js';
import { themes } from './theme.js';
import type { ThemeName } from './theme.js';

export type { ThemeName } from './theme.js';

export interface PlatformTuiOptions {
  platform: MastraPlatform;
  resourceId: string;
  projectId?: string;
  /** Color scheme; defaults to dark. Switch at runtime with Ctrl+K or /theme. */
  theme?: ThemeName;
}

/** What the app needs from its terminal: its height, a repaint and a way to finish. */
export interface PlatformAppHost {
  rows(): number;
  requestRender(): void;
  exit(): void;
}

const minimum = { columns: 70, rows: 18 };

/**
 * The whole workspace as one pi-tui component. It owns every key: global shortcuts first, then the
 * current screen. Each render fills the terminal exactly, so nothing scrolls.
 */
export class PlatformApp implements Component {
  #themeName: ThemeName;
  #project?: { id: string; name: string; handle: MastraProject };
  #view: View;
  #confirmation?: { key: string; message: string };
  #refreshListeners = new Set<() => void>();
  readonly #dirty = new DirtyRegistry();
  readonly #env: Env;
  readonly #shell: Shell;
  #tooSmall = false;

  constructor(
    private readonly options: PlatformTuiOptions,
    private readonly host: PlatformAppHost,
  ) {
    this.#themeName = options.theme ?? 'dark';
    applyThemeMode(this.#themeName);
    const app = this;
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
    this.#env = {
      get theme() {
        return themes[app.#themeName];
      },
      dirty: this.#dirty,
      shell: this.#shell,
      invalidate: () => host.requestRender(),
      onRefresh: listener => {
        this.#refreshListeners.add(listener);
        return () => this.#refreshListeners.delete(listener);
      },
    };
    const { projectId } = options;
    this.#view = projectId ? this.#workspace(projectId, projectId) : this.#projects();
  }

  #toggleTheme = () => {
    this.#themeName = this.#themeName === 'dark' ? 'light' : 'dark';
    applyThemeMode(this.#themeName);
    this.host.requestRender();
  };

  #projects(): View {
    return new Projects(this.#env, this.options.platform, {
      onTheme: this.#toggleTheme,
      onSelect: choice => this.#replace(this.#workspace(choice.id, choice.name)),
    });
  }

  #workspace(id: string, name: string): View {
    const handle = this.options.platform.getProject(id);
    this.#project = { id, name, handle };
    return new ProjectWorkspace(this.#env, handle, name, this.options.resourceId, {
      onTheme: this.#toggleTheme,
      onProjects: () => this.#shell.guard('p', 'switch projects', () => this.#leaveProject()),
    });
  }

  #leaveProject() {
    this.#project = undefined;
    this.#replace(this.#projects());
  }

  #replace(view: View) {
    this.#view.dispose();
    this.#view = view;
    this.host.requestRender();
  }

  #syncNotice() {
    if (this.#view instanceof ProjectWorkspace) this.#view.notice = this.#confirmation?.message;
  }

  handleInput(data: string): void {
    if (isKey(data, 'ctrl+q')) this.#shell.guard('q', 'quit', () => this.host.exit());
    else if (isKey(data, 'ctrl+p')) this.#shell.guard('p', 'switch projects', () => this.#leaveProject());
    else if (isKey(data, 'ctrl+r')) for (const listener of [...this.#refreshListeners]) listener();
    else if (isKey(data, 'escape') && this.#confirmation) {
      this.#confirmation = undefined;
      this.#syncNotice();
    }
    // Content stays switched off while too small, but keeps its state for when the terminal grows.
    else if (!this.#tooSmall) this.#view.handleKey(data);
    this.host.requestRender();
  }

  invalidate(): void {}

  render(width: number): string[] {
    const theme = this.#env.theme;
    const rows = this.host.rows();
    this.#tooSmall = width < minimum.columns || rows < minimum.rows;
    let lines: string[];
    if (this.#tooSmall)
      lines = [
        paint(
          `Resize to at least ${minimum.columns}×${minimum.rows} (now ${width}×${rows}). Your place is kept. Ctrl+Q exits.`,
          { color: theme.warning },
        ),
      ];
    else if (this.#project) lines = this.#view.render(width, rows, true);
    else
      lines = [
        ...header(theme, width, 'Projects'),
        ...block(
          this.#view.render(width - 2, rows - 3, true).map(line => ` ${line}`),
          rows - 3,
        ),
        footer(theme, width, 'Type to filter · ↑↓ select · Enter open · /theme · Ctrl+R refresh · Ctrl+Q quit'),
      ];
    return block(lines, rows).map(line => {
      const fitted = fitLine(line, width, true);
      return theme.background ? withBackground(fitted, theme.background, width) : fitted;
    });
  }

  dispose(): void {
    this.#view.dispose();
  }
}

/** Runs the workspace on `terminal` until the user quits. Exposed for tests; use `launchPlatformTui`. */
export function startPlatformTui(
  options: PlatformTuiOptions,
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
  const app = new PlatformApp(options, {
    rows: () => terminal.rows,
    requestRender: () => tui.requestRender(),
    exit: stop,
  });
  tui.addChild(app);
  tui.setFocus(app);
  tui.start();
  return { done, stop, tui };
}

export async function launchPlatformTui(options: PlatformTuiOptions): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('Mastra Workstation needs an interactive terminal.');
  const terminal = new ProcessTerminal();
  process.stdout.write('\x1b[?1049h');
  try {
    await startPlatformTui(options, terminal).done;
  } finally {
    process.stdout.write('\x1b[?1049l');
  }
}
