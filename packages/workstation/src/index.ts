import { stripVTControlCharacters } from 'node:util';
import { ProcessTerminal, TUI } from '@earendil-works/pi-tui';
import type { Component, Terminal } from '@earendil-works/pi-tui';
import type { MastraPlatform } from '@mastra/platform';
import { errorState, footer, header, stateView } from './components/chrome.js';
import type { ViewState } from './components/chrome.js';
import { Dialog } from './components/dialog.js';
import type { DialogOptions } from './components/dialog.js';
import { isKey } from './components/keys.js';
import type { ProjectList } from './components/rail.js';
import type { Env } from './components/screen.js';
import { block, fitLine, paint, withBackground } from './components/style.js';
import { describeError } from './conversation.js';
import { parseSgrMouse } from './mastracode/sgr.js';
import { applyThemeMode } from './mastracode/theme.js';
import { DirtyRegistry } from './navigation.js';
import type { Shell } from './navigation.js';
import type { PlatformKeyStore } from './platform-key.js';
import { ProjectWorkspace } from './project-workspace.js';
import type { WorkspaceEditorOptions } from './project-workspace.js';
import type { MastraCodeOptions } from './screens/mastra-code.js';
import { themes } from './theme.js';
import type { ThemeName } from './theme.js';

export type { ThemeName } from './theme.js';

export type { WorkspaceEditorOptions } from './project-workspace.js';
export type { MastraCodeOptions } from './screens/mastra-code.js';
export { runMastraCode } from './mastra-code/run.js';
export { takeMastraCodeLaunch } from './mastra-code/env.js';
export type { MastraCodeLaunchContext } from './mastra-code/env.js';
export type { EditorConnect, EditorConnectRequest, EditorLaunch, NvimRelease } from './editor/editor-session.js';

/** Who a sign-in signed in. */
export interface WorkstationUser {
  id: string;
  /** Named in the notice after signing in. */
  name?: string;
  /** The organization the sign-in chose; used only when a different person signed in. */
  organizationId?: string;
}

/** A browser sign-in the launcher started. */
export interface WorkstationSignIn {
  /** Where the sign-in starts; shown in case the browser didn't open. */
  url: string;
  /**
   * Takes the address a browser on another machine ended on. False when it isn't this sign-in's
   * callback; the sign-in keeps waiting.
   */
  paste(address: string): boolean;
  /** Who signed in, once the browser finishes; rejects when the sign-in ends without that. */
  done: Promise<WorkstationUser>;
}

/** Signing in again without leaving the Workstation, when the launcher can. */
export interface WorkstationAuth {
  /**
   * Starts a browser sign-in. Once `done` resolves, requests through `platform` carry the new
   * session, and the Workstation reloads what it shows. Aborting `signal` ends the sign-in.
   */
  signIn(signal: AbortSignal): Promise<WorkstationSignIn>;
}

export interface WorkstationOptions {
  platform: MastraPlatform;
  resourceId: string;
  projectId?: string;
  /** Color scheme; defaults to dark. Switch at runtime with Ctrl+K. */
  theme?: ThemeName;
  /** How the Mastra Code section starts Mastra Code. */
  mastraCode?: MastraCodeOptions;
  /** Neovim in the project's sandbox (Ctrl+E from the rail on Mastra Code). */
  editor?: WorkspaceEditorOptions;
  /**
   * Called after the user switches organizations in the rail, so the launcher can persist the
   * choice for the next start. The session already switched; a failure here only affects later launches.
   */
  onOrganizationChange?: (organizationId: string) => void | Promise<void>;
  /** Lets Ctrl+K › Sign in replace a refused session; without it, that explains how to restart. */
  auth?: WorkstationAuth;
  /**
   * Keeps the Platform API key entered under Knowledge, one per organization, for later starts.
   * Without it the key lasts for the session.
   */
  apiKeyStore?: WorkstationApiKeyStore;
  /**
   * Opens a web address in the user's browser, such as a Connect sign-in. Without it, links are
   * only shown for the user to open.
   */
  openUrl?: (url: string) => void;
}

/** Where entered Platform API keys are kept, by organization. */
export interface WorkstationApiKeyStore {
  load(organizationId: string): Promise<string | undefined>;
  /** `undefined` forgets the organization's key. */
  save(organizationId: string, apiKey: string | undefined): Promise<void>;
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
  /** Replaced wholesale when the user switches organizations. */
  #platform: MastraPlatform;
  #organization?: { id: string; name: string };
  /** Change only when someone else signs in. */
  #resourceId: string;
  /** Platform API keys entered or loaded this session, by organization. */
  #apiKeys = new Map<string, string | undefined>();
  /** Ends the sign-in in progress, closing its callback server. */
  #signInAbort?: AbortController;
  #dialog?: Dialog;
  /** Where the open dialog sat in the last render, so clicks can find it. */
  #dialogBox?: { top: number; left: number; width: number; height: number };
  #projects: { id: string; name: string }[] = [];
  #projectsState?: ViewState = { kind: 'loading', message: 'Loading projects…' };
  #projectLoads = 0;
  readonly #projectList: ProjectList;
  readonly #slots = new Map<string, ProjectSlot>();
  #current?: ProjectSlot;
  #confirmation?: { key: string; message: string };
  /** Set while quit waits for Neovim to say whether any buffer is unsaved; input meanwhile is dropped. */
  #settlingQuit = false;
  /** Counts quits that waited on Neovim, so one called off with Escape can't go ahead later. */
  #quitAttempt = 0;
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
    this.#platform = options.platform;
    this.#resourceId = options.resourceId;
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
            message: `${unsaved} will be discarded. Ctrl+${key.toUpperCase()} again to ${action}, Esc to stay`,
          };
        this.#syncNotice();
        host.requestRender();
      },
    };
    // A project asked for by ID opens at once; the list names it when it arrives.
    if (options.projectId) this.#open(options.projectId);
    this.#loadProjects();
    this.#nameOrganization();
  }

  /** Names the rail's organization row. Failing is fine: the row still opens the switcher. */
  #nameOrganization() {
    void this.#platform
      .listOrganizations()
      .then(organizations => {
        if (this.#disposed) return;
        const id = this.#platform.organizationId;
        const current = (id && organizations.find(org => org.id === id)) || organizations.find(org => org.isCurrent);
        if (current && !this.#organization) this.#organization = { id: current.id, name: current.name };
        this.host.requestRender();
      })
      .catch(() => {});
  }

  #switchOrganization = () => {
    // Bring Neovim's unsaved mark up to date while the user picks; the dialog keeps keys from Neovim.
    for (const slot of this.#slots.values()) void slot.workspace.settleUnsaved();
    const dialog = new Dialog({
      title: 'Switch organization',
      note: 'The workspace reloads with the organization you choose.',
      state: { kind: 'loading', message: 'Loading organizations…' },
      onSubmit: ({ choice }) => {
        if (!choice) return;
        if (choice.id === (this.#organization?.id ?? this.#platform.organizationId)) {
          this.#dialog = undefined;
          return;
        }
        const unsaved = this.#dirty.describe();
        if (unsaved) this.#confirmSwitch(choice, unsaved);
        else this.#applyOrganization(choice);
      },
      onCancel: () => (this.#dialog = undefined),
      onChange: () => this.host.requestRender(),
    });
    this.#dialog = dialog;
    void this.#platform
      .listOrganizations()
      .then(organizations => {
        if (this.#disposed || this.#dialog !== dialog) return;
        const id = this.#organization?.id ?? this.#platform.organizationId;
        dialog.choices = organizations.map(org => ({
          id: org.id,
          label: org.name,
          hint: org.role,
          current: id ? org.id === id : org.isCurrent,
        }));
        this.host.requestRender();
      })
      .catch(error => {
        if (this.#disposed || this.#dialog !== dialog) return;
        dialog.state = errorState(error);
        this.host.requestRender();
      });
  };

  /** Unsaved drafts would be dropped with their workspaces, so the switch asks first. */
  #confirmSwitch(choice: { id: string; label: string }, unsaved: string) {
    this.#dialog = new Dialog({
      title: `Switch to ${choice.label}?`,
      note: `${unsaved} will be discarded.`,
      submitLabel: 'Switch',
      onSubmit: () => this.#applyOrganization(choice),
      onCancel: () => (this.#dialog = undefined),
      onChange: () => this.host.requestRender(),
    });
  }

  #applyOrganization(choice: { id: string; label: string }) {
    this.#dialog = undefined;
    this.#platform = this.#platform.withOrganization(choice.id);
    this.#organization = { id: choice.id, name: choice.label };
    this.#reload();
    // The session already switched; persisting is for the next launch and may quietly fail.
    void Promise.resolve(this.options.onOrganizationChange?.(choice.id)).catch(() => {});
    this.host.requestRender();
  }

  /** Drops every project's workspace and lists projects again, as a new organization or person needs. */
  #reload() {
    for (const slot of this.#slots.values()) slot.workspace.dispose();
    this.#slots.clear();
    this.#current = undefined;
    this.#dirty.clear();
    this.#confirmation = undefined;
    this.#projects = [];
    this.#projectsState = { kind: 'loading', message: 'Loading projects…' };
    this.#loadProjects();
  }

  #signIn = () => {
    const auth = this.options.auth;
    const onChange = () => this.host.requestRender();
    const close = (dialog: Dialog) => () => {
      if (this.#dialog === dialog) this.#dialog = undefined;
    };
    if (!auth) {
      const dialog: Dialog = new Dialog({
        title: 'Sign in',
        note: 'This session uses an access token given at launch, so it can’t sign in again here. Restart mastra workstation with a valid token, or without one to use your mastra auth login.',
        submitLabel: 'Close',
        onSubmit: () => close(dialog)(),
        onCancel: () => close(dialog)(),
        onChange,
      });
      this.#dialog = dialog;
      return;
    }
    this.#signInAbort?.abort();
    const controller = new AbortController();
    this.#signInAbort = controller;
    const cancel = (dialog: Dialog) => () => {
      controller.abort();
      close(dialog)();
    };
    const starting: Dialog = new Dialog({
      title: 'Sign in',
      state: { kind: 'loading', message: 'Starting browser sign-in…' },
      onSubmit: () => {},
      onCancel: () => cancel(starting)(),
      onChange,
    });
    this.#dialog = starting;
    void auth
      .signIn(controller.signal)
      .then(login => {
        if (controller.signal.aborted || this.#disposed) return;
        const dialog: Dialog = new Dialog({
          title: 'Sign in',
          note: `Finish in your browser; this closes once you’re signed in, and everything here stays as it is. If no browser opened, visit ${login.url}`,
          fields: [
            {
              id: 'address',
              label: 'Or paste the address the browser ended on',
              placeholder: 'http://127.0.0.1:…/callback?…',
            },
          ],
          submitLabel: 'Use address',
          onSubmit: async ({ values }) => {
            if (!values.address) throw new Error('Finish in the browser, or paste the address it ended on.');
            if (!login.paste(values.address))
              throw new Error(
                'That isn’t this sign-in’s address. Copy the whole address from the browser’s address bar.',
              );
          },
          onCancel: () => cancel(dialog)(),
          onChange,
        });
        if (this.#dialog === starting) this.#dialog = dialog;
        return login.done.then(user => {
          if (this.#disposed) return;
          close(dialog)();
          this.#signedIn(user);
        });
      })
      .catch(error => {
        if (controller.signal.aborted || this.#disposed) return;
        const failed: Dialog = new Dialog({
          title: 'Sign-in failed',
          note: describeError(error),
          submitLabel: 'Try again',
          onSubmit: this.#signIn,
          onCancel: () => close(failed)(),
          onChange,
        });
        this.#dialog = failed;
      })
      .finally(() => {
        if (this.#signInAbort === controller) this.#signInAbort = undefined;
        this.host.requestRender();
      });
  };

  /**
   * The same person keeps every workspace: their reads go out again on the new session. Someone else
   * starts over in their organization, since threads and drafts belong to the person.
   */
  #signedIn(user: WorkstationUser) {
    if (user.id !== this.#resourceId) {
      this.#resourceId = user.id;
      if (user.organizationId) this.#platform = this.#platform.withOrganization(user.organizationId);
      this.#organization = undefined;
      this.#reload();
      this.#nameOrganization();
      return;
    }
    this.#loadProjects();
    if (!this.#organization) this.#nameOrganization();
    for (const slot of this.#slots.values()) for (const listener of [...slot.refreshListeners]) listener();
    if (this.#current) {
      this.#current.workspace.notice = `Signed in${user.name ? ` as ${user.name}` : ''}`;
      this.#current.workspace.prompting = false;
    }
  }

  /** A dialog a project asks for; the returned function closes it if it is still the open one. */
  #openDialog = (options: Omit<DialogOptions, 'onCancel' | 'onChange'>) => {
    const dialog = new Dialog({
      ...options,
      onCancel: () => {
        if (this.#dialog === dialog) this.#dialog = undefined;
      },
      onChange: () => this.host.requestRender(),
    });
    this.#dialog = dialog;
    this.host.requestRender();
    return () => {
      if (this.#dialog !== dialog) return;
      this.#dialog = undefined;
      this.host.requestRender();
    };
  };

  #newProject = () => {
    this.#dialog = new Dialog({
      title: 'New project',
      note: this.#organization ? `Created in ${this.#organization.name}.` : undefined,
      fields: [
        { id: 'name', label: 'Name', required: true, placeholder: 'my-project' },
        { id: 'region', label: 'Region (optional)', placeholder: 'us-east' },
      ],
      submitLabel: 'Create',
      onSubmit: async ({ values }) => {
        const project = await this.#platform.projects.create({
          name: values.name!,
          ...(values.region ? { region: values.region } : {}),
        });
        this.#dialog = undefined;
        this.#projects = [...this.#projects, { id: project.id, name: project.name }];
        this.#projectsState = undefined;
        this.#open(project.id);
        this.#loadProjects();
      },
      onCancel: () => (this.#dialog = undefined),
      onChange: () => this.host.requestRender(),
    });
  };

  #toggleTheme = () => {
    this.#themeName = this.#themeName === 'dark' ? 'light' : 'dark';
    applyThemeMode(this.#themeName);
    this.host.requestRender();
  };

  #loadProjects() {
    const token = ++this.#projectLoads;
    if (!this.#projects.length) this.#projectsState = { kind: 'loading', message: 'Loading projects…' };
    void this.#platform.projects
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
      this.#current.workspace.prompting = false;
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
      this.#platform.getProject(projectId),
      projectId,
      name,
      this.#resourceId,
      {
        onTheme: this.#toggleTheme,
        onOpenProject: id => this.#open(id),
        projects: () => this.#projectList,
        organization: () => this.#organization?.name,
        organizationId: () => this.#platform.organizationId,
        onSwitchOrganization: this.#switchOrganization,
        onNewProject: this.#newProject,
        onSignIn: this.#signIn,
        openDialog: this.#openDialog,
      },
      {
        mastraCode: this.options.mastraCode,
        editor: this.options.editor,
        platformKeys: this.#platformKeys(),
        openUrl: this.options.openUrl,
      },
    );
    const slot = { workspace, refreshListeners };
    this.#slots.set(projectId, slot);
    return slot;
  }

  /** The open organization's Platform API key, kept for the session and in the launcher's store when given. */
  #platformKeys(): PlatformKeyStore {
    const organizationId = this.#platform.organizationId ?? '';
    return {
      load: async () => {
        if (this.#apiKeys.has(organizationId)) return this.#apiKeys.get(organizationId);
        const key = organizationId ? await this.options.apiKeyStore?.load(organizationId) : undefined;
        this.#apiKeys.set(organizationId, key);
        return key;
      },
      save: async key => {
        this.#apiKeys.set(organizationId, key);
        if (organizationId) await this.options.apiKeyStore?.save(organizationId, key);
      },
    };
  }

  #syncNotice() {
    if (!this.#current) return;
    this.#current.workspace.notice = this.#settlingQuit
      ? 'Checking Neovim for unsaved buffers…'
      : this.#confirmation?.message;
    this.#current.workspace.prompting = !this.#settlingQuit && !!this.#confirmation;
  }

  handleInput(data: string): void {
    const reports = data.match(/\x1b\[<\d+;\d+;\d+[Mm]/g);
    if (reports) {
      if (!this.#tooSmall && !this.#confirmation && !this.#settlingQuit)
        for (const report of reports) {
          const event = parseSgrMouse(report);
          if (!event) continue;
          if (this.#dialog) this.#dialogMouse(event);
          else this.#current?.workspace.mouse(event, this.#width, this.host.rows());
        }
      this.host.requestRender();
      return;
    }
    if (this.#settlingQuit) {
      // Quit is waiting on Neovim's answer: keys now would reach Neovim after it was asked, and a second
      // Ctrl+Q would confirm a question nobody has seen, so input is dropped. Escape calls the quit off.
      if (isKey(data, 'escape')) {
        this.#settlingQuit = false;
        this.#quitAttempt++;
        this.#syncNotice();
      }
    } else if (isKey(data, 'ctrl+q')) {
      const quit = () => this.#shell.guard('q', 'quit', () => this.host.exit());
      // Keys just sent to Neovim may have left a buffer unsaved that the guard doesn't know of yet.
      const settling =
        this.#confirmation?.key === 'q'
          ? []
          : [...this.#slots.values()].flatMap(slot => slot.workspace.settleUnsaved() ?? []);
      if (!settling.length) quit();
      else {
        this.#settlingQuit = true;
        const attempt = ++this.#quitAttempt;
        this.#syncNotice();
        void Promise.all(settling).then(() => {
          if (attempt !== this.#quitAttempt) return;
          this.#settlingQuit = false;
          quit();
          this.#syncNotice();
          this.host.requestRender();
        });
      }
    } else if (this.#dialog && !this.#tooSmall) this.#dialog.handleKey(data);
    // The editor takes every key but quit, including the ones the shell would otherwise act on.
    else if (this.#current?.workspace.capturesKeys && !this.#confirmation && !this.#tooSmall)
      this.#current.workspace.handleKey(data);
    else if (isKey(data, 'ctrl+p')) {
      if (!this.#confirmation) this.#current?.workspace.searchProjects();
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

  /** Clicks inside the box reach the dialog; a press anywhere else backs out of it. */
  #dialogMouse(event: { kind: string; button?: number; row: number; col: number }) {
    const dialog = this.#dialog;
    const box = this.#dialogBox;
    if (!dialog || !box) return;
    if (event.kind === 'wheelUp') return dialog.wheel(-1);
    if (event.kind === 'wheelDown') return dialog.wheel(1);
    if (event.kind !== 'press' || event.button !== 0) return;
    // SGR rows and columns are 1-based; the recorded box is in 0-based frame coordinates.
    const row = event.row - 1;
    const col = event.col - 1;
    const inside = row >= box.top && row < box.top + box.height && col >= box.left && col < box.left + box.width;
    if (inside) dialog.click(row - box.top, col - box.left);
    else dialog.cancel();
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
    if (this.#dialog && !this.#tooSmall) {
      // The dialog lies over a dimmed frame whose footer names the dialog's keys; the rows it covers are
      // cleared edge to edge.
      lines = block(lines, rows).map(line => paint(stripVTControlCharacters(line), { color: theme.border }));
      lines[rows - 1] = footer(theme, width, this.#dialog.keys);
      const box = this.#dialog.render(theme, width);
      const top = Math.max(1, Math.floor((rows - box.lines.length) / 2));
      const left = Math.max(0, Math.floor((width - box.width) / 2));
      this.#dialogBox = { top, left, width: box.width, height: box.lines.length };
      while (lines.length < top) lines.push('');
      box.lines.forEach((line, index) => {
        if (top + index < rows) lines[top + index] = ' '.repeat(left) + line;
      });
    } else this.#dialogBox = undefined;
    return block(lines, rows).map(line => {
      const fitted = fitLine(line, width, true);
      return theme.background ? withBackground(fitted, theme.background, width) : fitted;
    });
  }

  dispose(): void {
    this.#disposed = true;
    this.#signInAbort?.abort();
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
