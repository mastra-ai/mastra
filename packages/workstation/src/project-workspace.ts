import { tmpdir, userInfo } from 'node:os';
import { basename, join, relative } from 'node:path';
import { visibleWidth } from '@earendil-works/pi-tui';
import { MastraPlatformError } from '@mastra/platform';
import type { MastraProject, PlatformEnvironment } from '@mastra/platform';
import { errorState, footer, header, sectionTitle, stateView } from './components/chrome.js';
import type { ViewState } from './components/chrome.js';
import type { DialogOptions } from './components/dialog.js';
import { isKey } from './components/keys.js';
import { Palette } from './components/palette.js';
import type { PaletteItem } from './components/palette.js';
import { currentEntryIndex, rail, railWidth } from './components/rail.js';
import type { ProjectList, RailTarget } from './components/rail.js';
import { Screen } from './components/screen.js';
import type { Env, View } from './components/screen.js';
import { block, columns, fitLine, paint, rule } from './components/style.js';
import { describeError, safeText } from './conversation.js';
import { askPrompt } from './editor/editor-session.js';
import type { EditorAsk, EditorConnect, NvimRelease } from './editor/editor-session.js';
import { EditorSandbox } from './editor/sandbox.js';
import { sshEditorConnect } from './editor/ssh.js';
import type { TerminalMouseEvent } from './mastracode/sgr.js';
import { domains, railEntries, scopeLabel, scopeNote } from './navigation.js';
import type {
  DomainId,
  InfrastructureCategory,
  MemoryLink,
  ObservabilityView,
  TraceLink,
  WorkspaceScope,
} from './navigation.js';
import { PlatformKey } from './platform-key.js';
import type { PlatformKeyStore } from './platform-key.js';
import { Agents } from './projects.js';
import { AgentTabs, agentStrip } from './screens/agent-tabs.js';
import type { AgentStripTarget, AgentTab } from './screens/agent-tabs.js';
import { Connections } from './screens/connections.js';
import { Development } from './screens/development.js';
import { EditorView } from './screens/editor.js';
import type { EditorSource } from './screens/editor.js';
import { FAILURE_SCAN, FleetView } from './screens/fleet.js';
import { Infrastructure } from './screens/infrastructure.js';
import { Knowledge } from './screens/knowledge.js';
import { MastraCodeView } from './screens/mastra-code.js';
import type { MastraCodeOptions } from './screens/mastra-code.js';
import { Memory } from './screens/memory.js';
import { Traces } from './screens/traces.js';
import { Workspace } from './workspace.js';

type Focus = 'rail' | 'content';

const EDITOR_LEAVE = 'Ctrl+\\ back to Mastra Code';
const EDITOR_OPEN = 'Ctrl+E editor';
/** While Mastra Code has the keys, the one that hands them back. */
const MASTRA_CODE_LEAVE = 'Ctrl+\\ navigation';
const EDITOR_THREAD_LEAVE = 'Ctrl+\\ back to the thread';
const SANDBOX_LEAVE = 'Ctrl+\\ back to the sandbox';
/** Every footer ends with these, so they are where the eye expects them from any section. */
const GLOBAL_KEYS = 'Ctrl+K go to · Ctrl+Q quit';
/** Footer hints that never give way to a narrow terminal: the ways to leave where you are. */
const KEPT_HINTS = [GLOBAL_KEYS, EDITOR_LEAVE, MASTRA_CODE_LEAVE, SANDBOX_LEAVE, 'Esc close'];
type Overlay = 'palette' | 'help' | undefined;

const keyHelp = [
  [
    'Ctrl+K',
    'Go to a section, agent, environment, project, theme or help, or sign in; opens on your last jump from here',
  ],
  ['Tab', 'Next pane: chat → threads → navigation → content'],
  ['Esc', 'Back out one level: cancel, close details, then return to navigation'],
  ['↑↓', 'Move through sections in the rail'],
  ['Enter', 'Open the highlighted item; in a prompt, send it'],
  ['Shift+Enter', 'In a prompt, a new line (Alt+Enter and Ctrl+J too)'],
  ['←→', 'Switch tabs: the agent list and Fleet, infrastructure categories, trace payloads'],
  ['1–8', 'From the rail, open the nth section'],
  ['?', 'From the rail, this help'],
  ['Mouse', 'Click to select and open; the wheel moves lists and scrolls details'],
  [
    'Ctrl+\\',
    'In Mastra Code, hand the keys back to the Workstation; in Neovim or a terminal, back to where it opened',
  ],
  ['Ctrl+E', 'From the rail on Mastra Code, Neovim in the project’s sandbox; on an agent, its configuration'],
  ['Ctrl+D', 'From the rail on Mastra Code, diff what changed in Neovim’s directory'],
  ['Ctrl+A', 'Back to Agents, on the tab you left: the agent list or Fleet'],
  ['Ctrl+N', 'New thread with the open agent; in the agent list, a new agent'],
  ['Ctrl+O', 'On an agent thread, Neovim in its sandbox; on a sandbox’s page, Neovim in that sandbox'],
  ['Ctrl+T', 'The open agent’s schedules; on a sandbox’s page, a terminal in that sandbox'],
  ['f', 'In Traces or Fleet, have Mastra Code diagnose the failed trace or agent'],
  ['Ctrl+R', 'Refresh the visible data'],
  ['Ctrl+P', 'Search projects; each keeps its place'],
  ['Ctrl+Q', 'Quit: agent runs keep going on Platform; Mastra Code is closed'],
];

/** Neovim in the project's sandbox, over SSH (Ctrl+E from the rail on Mastra Code). */
export interface WorkspaceEditorOptions {
  /**
   * The directory holding the install's SSH key and the host keys it has seen (the `mastra
   * workstation` launcher uses `~/.mastra/workstation-ssh`; without one, a per-user directory under
   * the system temp directory).
   */
  sshDir?: string;
  /** The Neovim release a sandbox without one installs, with each archive's SHA-256; the download must match. */
  nvim?: NvimRelease;
  /**
   * A Neovim config directory on this machine (such as `~/.config/nvim`) to run in every sandbox editor in place of
   * the Workstation's VS Code-style profile. It's copied in, and again whenever it changes.
   */
  nvimConfig?: string;
  /** Replaces the SSH transport. */
  connect?: EditorConnect;
  /** Where each project's sandbox id is kept, so later sessions reconnect to it instead of creating another. */
  sandboxStore?: {
    load(projectId: string): Promise<string | undefined> | string | undefined;
    save(projectId: string, sandboxId: string): Promise<void> | void;
  };
}

export interface ProjectWorkspaceHandlers {
  onTheme: () => void;
  /** Shows another project; this workspace is kept as it is. */
  onOpenProject: (projectId: string) => void;
  /** Every project the user can open, shared by all projects' rails. */
  projects: () => ProjectList;
  /** The organization's name for the rail, once known. */
  organization: () => string | undefined;
  /** The organization the Workstation has open, for Mastra Code. */
  organizationId: () => string | undefined;
  /** Opens the shell's organization switcher dialog. */
  onSwitchOrganization: () => void;
  /** Opens the shell's new-project dialog. */
  onNewProject: () => void;
  /** Starts signing in again, for a session the Platform refused. */
  onSignIn: () => void;
  /** Opens a dialog over the whole app; the returned function closes it. */
  openDialog: (options: Omit<DialogOptions, 'onCancel' | 'onChange'>) => () => void;
}

/**
 * One project: header, navigation rail, the current section and a footer. Sections are created on
 * first visit and kept, so their selection, drafts and live threads survive navigation.
 */
export class ProjectWorkspace extends Screen {
  /** Shown in the footer while a guarded action waits for confirmation. */
  notice?: string;
  /**
   * Set while `notice` asks for a key, such as a guarded action's confirmation. It then shows
   * whole, since it names its own keys; any other notice is shortened before Go to and Quit drop.
   */
  prompting = false;
  #domain: DomainId = 'mastra-code';
  #focus: Focus = 'content';
  /** Index into `railEntries` the rail cursor sits on while the sections part has focus. */
  #sectionCursor = 0;
  /** What each rail row targets in the last render, so clicks can land on the project and sections. */
  railTargets: (RailTarget | undefined)[] = [];
  #active = true;
  #overlay: Overlay;
  #palette?: Palette;
  /** Per section, the palette item last run from it. */
  readonly #lastJump = new Map<string, string>();
  #scope: WorkspaceScope = {};
  #key?: PlatformKey;
  #environments: PlatformEnvironment[] = [];
  #environmentState?: ViewState = { kind: 'loading', message: 'Loading environments…' };
  #localNotice = '';
  #agentId?: string;
  #agents?: View;
  /** Kept between agents, so returning shows the list at once while it reloads. */
  #agentTabs?: AgentTabs;
  /** A guarded switch or return waiting for its confirming Ctrl+A. */
  #pendingAgentAction?: { action: string; run: () => void };
  /** Where the open agent's tab row put its labels, so clicks can land on them. */
  #strip?: { start: number; end: number; target: AgentStripTarget }[];
  #traces?: Traces;
  #infrastructure?: Infrastructure;
  #development?: Development;
  #knowledge?: Knowledge;
  #connections?: Connections;
  #memory?: Memory;
  #mastraCode: MastraCodeView;
  #sandbox?: EditorSandbox;
  #editor?: EditorView;
  /** The Mastra Code section shows the editor instead of Mastra Code. */
  #editing = false;
  #memoryLinks = 0;
  #traceLinks = 0;

  constructor(
    env: Env,
    private readonly project: MastraProject,
    readonly projectId: string,
    /** Replaced once the project list names the project. */
    public projectName: string,
    private readonly resourceId: string,
    private readonly handlers: ProjectWorkspaceHandlers,
    private readonly options: {
      mastraCode?: MastraCodeOptions;
      editor?: WorkspaceEditorOptions;
      platformKeys?: PlatformKeyStore;
      openUrl?: (url: string) => void;
    } = {},
  ) {
    super(env);
    this.#agents = this.#agentsView();
    // The Mastra Code section is the default view, so it exists before the first render.
    this.#mastraCode = new MastraCodeView(
      env,
      { projectId, resourceId, organizationId: handlers.organizationId },
      options.mastraCode,
    );
    this.changed();
  }

  protected override effects(): void {
    this.effect('environments', [this.refreshes], () => {
      let disposed = false;
      this.#environmentState = { kind: 'loading', message: 'Loading environments…' };
      void this.project.environments
        .list()
        .then(items => {
          if (disposed) return;
          this.#environments = items;
          if (this.#infrastructure) this.#infrastructure.environments = items;
          if (this.#traces) this.#traces.environments = items;
          this.#environmentState = items.length
            ? undefined
            : { kind: 'empty', message: 'This project has no environments.' };
          // Infrastructure says what an empty project means for the category on screen itself.
          if (this.#infrastructure) this.#infrastructure.environmentState = undefined;
          this.changed();
        })
        .catch(error => {
          if (disposed) return;
          this.#environmentState = errorState(error);
          if (this.#infrastructure) this.#infrastructure.environmentState = this.#environmentState;
          this.changed();
        });
      return () => {
        disposed = true;
      };
    });
    // A refreshed list that no longer has the selected environment drops back to project scope, visibly.
    const state = this.#environmentState;
    if ((!state || state.kind === 'empty') && this.#scope.environmentId)
      if (!this.#environments.some(item => item.id === this.#scope.environmentId)) {
        this.#localNotice = `${this.#scope.environmentName} no longer exists; showing project-wide data.`;
        this.#setScope({});
      }
  }

  #ensureAgentTabs(): AgentTabs {
    this.#agentTabs ??= new AgentTabs(
      this.env,
      new Agents(
        this.env,
        this.project,
        (id, options) => this.#openAgent(id, options),
        () => this.#newAgent(),
      ),
      () => this.#fleetView(),
    );
    return this.#agentTabs;
  }

  #agentsView(options: { configure?: boolean; threadId?: string } = {}): View {
    const agentId = this.#agentId;
    if (!agentId) {
      if (this.#agentTabs) this.#agentTabs.list.reload();
      return this.#ensureAgentTabs();
    }
    // The open agent's tab row lists every agent, so the list loads even when a link opened the agent.
    this.#ensureAgentTabs();
    return new Workspace(
      this.env,
      this.project,
      agentId,
      this.resourceId,
      {
        onBack: () => this.#openAgent(undefined),
        onTrace: link => this.#openTrace(link),
        onMemory: link => this.#openMemory(link),
        openDialog: options => this.handlers.openDialog(options),
        agentName: id => this.#agentTabs?.list.agents.find(agent => agent.id === id)?.name,
        editor: build => {
          const reach = this.#editorReach();
          return new EditorView(this.env, { ...reach, ...build(reach) });
        },
        exec: sandboxId => this.#editorReach().exec(sandboxId),
      },
      options,
    );
  }

  /** Opens the Agents section on its Fleet tab. */
  #showFleet() {
    this.#leaveAgent('fleet');
  }

  /**
   * Closes the open agent for the agent list or Fleet (`tab`, or the tab it was left on), asking
   * first when that would discard unsent input.
   */
  #leaveAgent(tab?: AgentTab) {
    const leave = () => {
      this.#openAgent(undefined);
      this.#choose('agents');
      if (tab) this.#agentTabs?.show(tab);
      this.#syncVisible();
    };
    this.#guardAgent('return to agents', leave);
  }

  /**
   * Runs `run` when the open agent can be left without losing input; otherwise asks, and the Ctrl+A
   * that confirms runs this same action rather than plain "return to agents".
   */
  #guardAgent(action: string, run: () => void) {
    if (!this.#agentId) return run();
    const confirmed = () => {
      this.#pendingAgentAction = undefined;
      run();
    };
    this.#pendingAgentAction = { action, run: confirmed };
    this.env.shell.guard('a', action, confirmed);
  }

  /** Opens another agent in place of the open one, asking first when that would discard unsent input. */
  #switchAgent(agentId: string, name: string) {
    this.#choose('agents');
    if (agentId === this.#agentId) return;
    this.#guardAgent(`open ${name}`, () => this.#openAgent(agentId));
  }

  #fleetView(): FleetView {
    return new FleetView(this.env, this.project, this.resourceId, {
      onOpenAgent: agentId => this.#openAgent(agentId),
      onOpenThread: (agentId, threadId) => this.#openAgent(agentId, { threadId }),
      onDiagnose: agent =>
        this.#diagnose(
          `Diagnose agent ${agent.id}: why have its runs failed in the last 24 hours?`,
          agent.uncounted
            ? `${agent.name} has none of the project's ${FAILURE_SCAN} newest failed runs; Enter asks Mastra Code to read its own. Its diagnosis tools only read.`
            : `Enter asks Mastra Code to diagnose ${agent.name}; its diagnosis tools only read.`,
        ),
      openDialog: options => this.handlers.openDialog(options),
    });
  }

  #openAgent(agentId: string | undefined, options: { configure?: boolean; threadId?: string } = {}) {
    if (agentId === this.#agentId) {
      if (options.threadId && this.#agents instanceof Workspace) this.#agents.openThread(options.threadId);
      return;
    }
    if (this.#agents !== this.#agentTabs) this.#agents?.dispose();
    this.#agentId = agentId;
    this.#agents = this.#agentsView(options);
    this.#syncVisible();
    this.changed();
  }

  /** Creates a managed agent from a dialog and opens a conversation with it. */
  #newAgent() {
    const close = this.handlers.openDialog({
      title: 'New managed agent',
      note: `Created in ${safeText(this.projectName)}; it runs on the Platform.`,
      fields: [
        { id: 'name', label: 'Name', required: true, placeholder: 'release-notes' },
        { id: 'instructions', label: 'Instructions', required: true, placeholder: 'What the agent does and how' },
        { id: 'model', label: 'Model (optional)', placeholder: 'Platform default, or provider/model' },
      ],
      submitLabel: 'Create',
      onSubmit: async ({ values }) => {
        let agentId: string;
        try {
          const agent = await this.project.createAgent({
            name: values.name!,
            instructions: values.instructions!,
            ...(values.model ? { model: values.model } : {}),
          });
          agentId = agent.id;
        } catch (error) {
          const created =
            error instanceof MastraPlatformError ? (error.body as { id?: unknown } | undefined) : undefined;
          // Created but unreadable: retrying the dialog would create a second agent.
          if (typeof created?.id !== 'string') throw error;
          close();
          this.#choose('agents');
          this.#openAgent(undefined);
          this.#agentTabs?.list.reload();
          this.#localNotice = `${describeError(error)} It is in the list once the Platform serves it.`;
          this.changed();
          return;
        }
        close();
        this.#choose('agents');
        this.#openAgent(agentId);
      },
    });
  }

  #openMemory(link: Omit<MemoryLink, 'id'>) {
    this.#choose('memory');
    this.#memory!.link = { ...link, id: ++this.#memoryLinks };
  }

  #openTrace(link: Omit<TraceLink, 'id'>) {
    this.#choose('traces', true, undefined, 'traces');
    this.#traces!.link = { ...link, id: ++this.#traceLinks };
  }

  #setScope(scope: WorkspaceScope) {
    this.#scope = scope;
    if (this.#traces) this.#traces.scope = scope;
    if (this.#infrastructure) this.#infrastructure.scope = scope;
  }

  /** False while another project is shown: its sections stop reading and polling until it returns. */
  set active(active: boolean) {
    if (this.#active === active) return;
    this.#active = active;
    if (!active && this.#overlay === 'palette') this.#overlay = undefined;
    this.#syncVisible();
    this.changed();
  }

  get active(): boolean {
    return this.#active;
  }

  /** Ctrl+P, or a click on the rail's project: searches every project the login can open. */
  searchProjects() {
    this.#overlay = 'palette';
    this.#palette = new Palette(() => this.#projectItems(), undefined, undefined, {
      title: 'Projects',
      placeholder: 'Search projects',
    });
    this.changed();
  }

  #projectItems(): PaletteItem[] {
    const state = this.handlers.projects().state;
    return [
      ...this.handlers.projects().items.map(project => ({
        id: `project:${project.id}`,
        label: `Project: ${project.name}`,
        hint: project.id === this.projectId ? 'project · current' : 'project',
        run: () => {
          this.#overlay = undefined;
          if (project.id !== this.projectId) this.handlers.onOpenProject(project.id);
          this.changed();
        },
      })),
      ...(state ? [{ id: 'project:state', label: 'Projects', hint: state.message, run: () => undefined }] : []),
      {
        id: 'project:new',
        label: 'New project…',
        hint: 'workspace',
        run: () => {
          this.#overlay = undefined;
          this.changed();
          this.handlers.onNewProject();
        },
      },
    ];
  }

  #syncVisible() {
    const shown = (domain: DomainId) => this.#active && this.#domain === domain;
    if (this.#traces) this.#traces.visible = shown('traces');
    if (this.#infrastructure) this.#infrastructure.visible = shown('infrastructure');
    if (this.#development) this.#development.visible = shown('development');
    if (this.#knowledge) this.#knowledge.visible = shown('knowledge');
    if (this.#memory) this.#memory.visible = shown('memory');
    if (this.#connections) this.#connections.visible = shown('connections');
    if (this.#agentTabs) this.#agentTabs.visible = shown('agents') && this.#agents === this.#agentTabs;
  }

  /** The infrastructure category on screen, used to highlight the matching rail entry. */
  #infraCategory(): InfrastructureCategory | undefined {
    return this.#domain === 'infrastructure' ? this.#infrastructure?.category : undefined;
  }

  /** The Traces view on screen, used to highlight the matching rail entry. */
  #tracesView(): ObservabilityView | undefined {
    return this.#domain === 'traces' ? (this.#traces?.view ?? 'traces') : undefined;
  }

  #currentEntry(): number {
    return Math.max(0, currentEntryIndex(this.#domain, this.#infraCategory(), this.#tracesView()));
  }

  /** Opens the rail entry at `index`: its domain and, for infrastructure or traces, its category or view. */
  #chooseEntry(index: number) {
    const entry = railEntries[index];
    if (entry) this.#choose(entry.domain, true, entry.category, entry.view);
  }

  #choose(next: DomainId, focusContent = true, category?: InfrastructureCategory, view?: ObservabilityView) {
    this.#domain = next;
    if (next === 'traces' && !this.#traces) {
      this.#traces = new Traces(
        this.env,
        this.project,
        this.#scope,
        trace =>
          this.#diagnose(
            // The trace id alone: span names are telemetry, so they reach the model only through the
            // diagnosis tools, which redact what they read.
            `Diagnose trace ${trace.traceId}: why did it fail?`,
            `Enter asks Mastra Code to diagnose ${trace.traceId}; its diagnosis tools only read.`,
          ),
        scope => {
          this.#setScope(scope);
          this.changed();
        },
      );
      this.#traces.environments = this.#environments;
    }
    if (next === 'infrastructure' && !this.#infrastructure) {
      this.#infrastructure = new Infrastructure(
        this.env,
        this.project,
        this.#scope,
        scope => {
          this.#setScope(scope);
          this.changed();
        },
        this.#platformKey(),
        this.#editorReach(),
      );
      this.#infrastructure.environments = this.#environments;
      const state = this.#environmentState;
      this.#infrastructure.environmentState = state?.kind === 'empty' ? undefined : state;
    }
    if (next === 'development' && !this.#development) this.#development = new Development(this.env, this.project);
    if (next === 'knowledge' && !this.#knowledge)
      this.#knowledge = new Knowledge(this.env, this.project, this.#platformKey());
    if (next === 'memory' && !this.#memory) this.#memory = new Memory(this.env, this.project);
    if (next === 'connections' && !this.#connections)
      this.#connections = new Connections(this.env, this.project, this.options.openUrl);
    if (category && this.#infrastructure) this.#infrastructure.show(category);
    if (view && this.#traces) this.#traces.show(view);
    this.#sectionCursor = this.#currentEntry();
    this.#syncVisible();
    this.#overlay = undefined;
    this.#localNotice = '';
    if (focusContent) this.#focus = 'content';
    this.changed();
  }

  #paletteItems(): PaletteItem[] {
    const scope = this.#scope;
    const close = () => {
      this.#overlay = undefined;
      this.changed();
    };
    const state = this.#environmentState;
    return [
      ...(() => {
        const entries: PaletteItem[] = [];
        let group = 'section';
        railEntries.forEach((item, index) => {
          if (item.group) group = item.group;
          entries.push({
            id: `entry:${item.domain}${item.category ? `:${item.category}` : ''}${item.view ? `:${item.view}` : ''}`,
            label: item.label,
            hint: group.toLowerCase(),
            run: () => this.#chooseEntry(index),
          });
          if (item.domain === 'agents')
            entries.push({ id: 'entry:fleet', label: 'Fleet', hint: 'agents · tab', run: () => this.#showFleet() });
        });
        return entries;
      })(),
      {
        id: 'scope:project',
        label: 'Project-wide',
        hint: scope.environmentId ? 'scope' : 'scope · current',
        run: () => {
          this.#setScope({});
          close();
        },
      },
      {
        id: 'org:switch',
        label: 'Switch organization…',
        hint: 'workspace',
        run: () => {
          close();
          this.handlers.onSwitchOrganization();
        },
      },
      ...(this.#agentTabs?.list.agents ?? []).map(agent => ({
        id: `agent:${agent.id}`,
        label: `Agent: ${agent.name}`,
        hint: agent.id === this.#agentId ? 'agents · open' : 'agents',
        run: () => {
          close();
          this.#switchAgent(agent.id, agent.name);
        },
      })),
      {
        id: 'agent:new',
        label: 'New managed agent…',
        hint: 'agents',
        run: () => {
          close();
          this.#newAgent();
        },
      },
      {
        id: 'editor',
        label: 'Neovim in the sandbox',
        hint: 'Mastra Code · editor',
        run: () => {
          close();
          this.#showEditor(true);
        },
      },
      {
        id: 'sign-in',
        label: 'Sign in…',
        hint: 'account · browser',
        run: () => {
          close();
          this.handlers.onSignIn();
        },
      },
      ...this.#projectItems().filter(item => item.id === 'project:new'),
      ...this.#environments.map(environment => ({
        id: `scope:${environment.id}`,
        label: `Environment: ${environment.name}`,
        hint: [environment.type, environment.region, environment.id === scope.environmentId ? 'current' : undefined]
          .filter(Boolean)
          .join(' · '),
        run: () => {
          this.#setScope({ environmentId: environment.id, environmentName: environment.name });
          close();
        },
      })),
      ...(state && state.kind !== 'empty'
        ? [{ id: 'scope:state', label: 'Environments', hint: state.message, run: close }]
        : []),
      {
        id: 'theme',
        label: `Switch to ${this.env.theme.name === 'dark' ? 'light' : 'dark'} theme`,
        run: () => {
          this.handlers.onTheme();
          close();
        },
      },
      {
        id: 'help',
        label: 'Keyboard help',
        run: () => {
          this.#overlay = 'help';
          this.changed();
        },
      },
      ...this.#projectItems().filter(item => item.id.startsWith('project:') && item.id !== 'project:new'),
    ];
  }

  #content(): View | undefined {
    if (this.#domain === 'agents') return this.#threadEditor() ?? this.#agents;
    if (this.#domain === 'traces') return this.#traces;
    if (this.#domain === 'infrastructure') return this.#infrastructure;
    if (this.#domain === 'development') return this.#development;
    if (this.#domain === 'knowledge') return this.#knowledge;
    if (this.#domain === 'memory') return this.#memory;
    if (this.#domain === 'connections') return this.#connections;
    if (this.#domain === 'mastra-code') return this.#editing ? this.#editor : this.#mastraCode;
    return undefined;
  }

  /** See `EditorView.settleUnsaved`; the project's editor and every agent thread's. */
  settleUnsaved(): Promise<void> | undefined {
    const settling = [
      this.#editor?.settleUnsaved(),
      this.#agentWorkspace()?.settleUnsaved(),
      this.#infrastructure?.settleUnsaved(),
    ].filter((promise): promise is Promise<void> => Boolean(promise));
    return settling.length ? Promise.all(settling).then(() => undefined) : undefined;
  }

  #agentWorkspace(): Workspace | undefined {
    return this.#agents instanceof Workspace ? this.#agents : undefined;
  }

  /** Neovim in the open agent thread's sandbox, while it shows in the Agents section. */
  #threadEditor(): EditorView | undefined {
    return this.#domain === 'agents' ? this.#agentWorkspace()?.editor : undefined;
  }

  /** Mastra Code, Neovim or a sandbox's shell has focus: every key but Ctrl+\\ and quit goes to it. */
  get capturesKeys(): boolean {
    return (
      ((this.#domain === 'mastra-code' && (this.#editing || this.#mastraCode.isOpen)) ||
        Boolean(this.#threadEditor()) ||
        this.#sandboxTerminal()) &&
      this.#focus === 'content' &&
      !this.#overlay &&
      !this.env.shell.confirming
    );
  }

  /** A sandbox page's Neovim or shell, while it shows in the Infrastructure section. */
  #sandboxTerminal(): boolean {
    return this.#domain === 'infrastructure' && Boolean(this.#infrastructure?.capturesKeys);
  }

  /** The organization API key Knowledge, file systems and browser sessions read with, shared between them. */
  #platformKey(): PlatformKey {
    return (this.#key ??= new PlatformKey(this.project, this.options.platformKeys));
  }

  #editorView(): EditorView {
    if (this.#editor) return this.#editor;
    const sandboxStore = this.options.editor?.sandboxStore;
    const sandbox = (this.#sandbox ??= new EditorSandbox({
      project: this.project,
      ...(sandboxStore
        ? {
            sandboxStore: {
              load: () => sandboxStore.load(this.projectId),
              save: (sandboxId: string) => sandboxStore.save(this.projectId, sandboxId),
            },
          }
        : {}),
    }));
    this.#editor = new EditorView(this.env, {
      ...this.#editorReach(),
      workspace: onStep => sandbox.workspace(onStep),
      ask: ask => this.#askAbout(ask),
    });
    return this.#editor;
  }

  /** How Neovim reaches a sandbox: its commands, its SSH connection and the Neovim it installs. */
  #editorReach(): Pick<EditorSource, 'exec' | 'connect' | 'nvim' | 'nvimConfig'> {
    const options = this.options.editor ?? {};
    // The workspace proxy turns down a CLI sign-in, so sandboxes are reached with the organization key.
    const key = this.#platformKey();
    const sandboxes = () => key.project.sandboxes;
    return {
      exec: sandboxId => async (command, execOptions) => {
        await key.ready;
        const { exitCode, stdout, stderr } = await sandboxes().exec(sandboxId, command, execOptions);
        return { exitCode, stdout, stderr };
      },
      connect:
        options.connect ??
        sshEditorConnect({
          dir: options.sshDir ?? join(tmpdir(), `mastra-workstation-ssh-${userInfo().username}`),
          lease: (sandboxId, publicKey, signal) =>
            sandboxes().createSshLease(sandboxId, { publicKey, ...(signal ? { signal } : {}) }),
        }),
      ...(options.nvim ? { nvim: options.nvim } : {}),
      ...(options.nvimConfig ? { nvimConfig: options.nvimConfig } : {}),
    };
  }

  /** Lines picked in the editor go to Mastra Code with the question left to the user; Ctrl+E goes back. */
  #askAbout(ask: EditorAsk) {
    const { prompt, notice } = askPrompt(ask, "the project's sandbox");
    this.#editing = false;
    this.#choose('mastra-code');
    this.#mastraCode.prefill(prompt, notice, { keepLines: true });
  }

  /** Opens Mastra Code with a diagnosis prompt ready to send. */
  #diagnose(prompt: string, notice: string) {
    this.#editing = false;
    this.#choose('mastra-code');
    this.#mastraCode.prefill(prompt, notice);
  }

  /** Shows the editor in the Mastra Code section (opening Neovim, or a diff, the first time) or Mastra Code. */
  #showEditor(show: boolean, diff = false) {
    this.#choose('mastra-code');
    this.#editing = show;
    if (show) {
      const editor = this.#editorView();
      if (diff) void editor.diff();
      else editor.open();
    }
    this.changed();
  }

  handleKey(data: string): boolean {
    const shell = this.env.shell;
    if (this.capturesKeys) {
      if (!isKey(data, 'ctrl+\\')) this.#content()?.handleKey(data);
      else if (this.#threadEditor()) this.#agentWorkspace()?.closeEditor();
      else if (this.#sandboxTerminal()) this.#infrastructure?.release();
      else if (this.#editing) this.#showEditor(false);
      else {
        this.#focus = 'rail';
        this.#sectionCursor = this.#currentEntry();
        this.changed();
      }
      return true;
    }
    // The guard owns confirmation, so Ctrl+A must reach it while one is pending.
    if (isKey(data, 'ctrl+a')) {
      const pending = shell.confirming ? this.#pendingAgentAction : undefined;
      if (pending) shell.guard('a', pending.action, pending.run);
      else this.#leaveAgent();
      return true;
    }
    if (shell.confirming) return false;
    if (isKey(data, 'ctrl+e') && this.#domain === 'mastra-code' && !this.#overlay) {
      this.#showEditor(true);
      return true;
    }
    if (isKey(data, 'ctrl+d') && this.#domain === 'mastra-code' && !this.#overlay) {
      this.#showEditor(true, true);
      return true;
    }
    if (isKey(data, 'ctrl+k')) {
      this.#overlay = this.#overlay === 'palette' ? undefined : 'palette';
      if (this.#overlay === 'palette') {
        const from = `${this.#domain}:${this.#infraCategory() ?? ''}`;
        this.#palette = new Palette(
          () => this.#paletteItems(),
          this.#lastJump.get(from),
          item => this.#lastJump.set(from, item.id),
        );
      }
      this.changed();
      return true;
    }
    if (isKey(data, 'escape')) {
      if (this.#overlay) this.#overlay = undefined;
      else if (this.#focus === 'content' && !this.#content()?.handleKey(data)) {
        this.#focus = 'rail';
        this.#sectionCursor = this.#currentEntry();
      }
      this.changed();
      return true;
    }
    if (isKey(data, 'tab')) {
      if (this.#overlay) return true;
      if (this.#focus === 'rail') this.#focus = 'content';
      else if (!this.#content()?.handleKey(data)) {
        this.#focus = 'rail';
        this.#sectionCursor = this.#currentEntry();
      }
      this.changed();
      return true;
    }
    if (this.#overlay === 'palette') {
      const consumed = this.#palette?.handleKey(data) ?? false;
      this.env.invalidate();
      return consumed;
    }
    if (this.#overlay) return false;
    if (this.#focus === 'content') {
      if (this.#content()?.handleKey(data)) return true;
      // Screens leave digits unconsumed outside text entry, so the section shortcuts work everywhere.
      const section = /^[1-9]$/.test(data) ? domains[Number(data) - 1] : undefined;
      if (!section) return false;
      this.#choose(section.id);
      this.changed();
      return true;
    }
    const number = Number(data);
    if (isKey(data, 'up')) this.#sectionCursor = Math.max(0, this.#sectionCursor - 1);
    else if (isKey(data, 'down')) this.#sectionCursor = Math.min(railEntries.length - 1, this.#sectionCursor + 1);
    else if (/^[1-9]$/.test(data) && number <= domains.length) this.#choose(domains[number - 1]!.id, false);
    else if (isKey(data, 'enter')) this.#chooseEntry(this.#sectionCursor);
    else if (data === '?') this.#overlay = 'help';
    else return false;
    this.changed();
    return true;
  }

  #hints(): string {
    if (this.#overlay) return 'Esc close';
    if (this.#focus === 'rail')
      return `↑↓ move · Enter open · Tab content · ? help · Ctrl+P projects${
        this.#domain === 'mastra-code' ? ' · Ctrl+E editor · Ctrl+D diff' : ''
      } · ${GLOBAL_KEYS}`;
    if (this.#domain === 'agents' && this.#agents instanceof Workspace && this.#agents.configuring)
      return `Ctrl+A agents · ${GLOBAL_KEYS}`;
    if (this.#domain === 'agents' && this.#agents instanceof Workspace && this.#agents.scheduling)
      return `Ctrl+A agents · Ctrl+R refresh · ${GLOBAL_KEYS}`;
    if (this.#threadEditor()) return `${EDITOR_THREAD_LEAVE} · Ctrl+Q quit`;
    if (this.#sandboxTerminal()) return `${SANDBOX_LEAVE} · Ctrl+Q quit`;
    if (this.#domain === 'infrastructure' && this.#infrastructure?.sandboxOpen)
      return `Ctrl+O Neovim · Ctrl+T terminal · Esc sandboxes · Ctrl+R refresh · ${GLOBAL_KEYS}`;
    if (this.#domain === 'agents' && this.#agentId)
      return `Tab threads · Ctrl+N new thread · Ctrl+O sandbox · Ctrl+T schedules · Ctrl+E configure · Ctrl+A agents · Esc navigation · ${GLOBAL_KEYS}`;
    if (this.#domain === 'agents' && this.#agentTabs?.tab === 'fleet')
      return `←→ tabs · Tab blocked/threads/agents · Enter open · d delegate · f diagnose · Esc navigation · Ctrl+R refresh · ${GLOBAL_KEYS}`;
    if (this.#domain === 'agents') return `←→ tabs · Esc navigation · Ctrl+R refresh · ${GLOBAL_KEYS}`;
    if (['traces', 'infrastructure', 'development', 'knowledge', 'memory', 'connections'].includes(this.#domain))
      return `Ctrl+R refresh · ${GLOBAL_KEYS}`;
    // Neovim and Mastra Code take Ctrl+K; only the way back and quit stay the Workstation's.
    if (this.#editing) return `${EDITOR_LEAVE} · Ctrl+Q quit`;
    if (this.#mastraCode.isOpen) return `${MASTRA_CODE_LEAVE} · Ctrl+Q quit`;
    return `${this.#mastraCode.startable ? 'Enter start Mastra Code · ' : ''}${EDITOR_OPEN} · Ctrl+D diff · Esc navigation · ${GLOBAL_KEYS}`;
  }

  /**
   * The notice and hints that fit the footer in `width` columns. Hints drop from the end of the
   * section's own keys first, so Go to, Quit and the way back from Mastra Code or Neovim always show;
   * a notice too long for what is left is shortened rather than pushing those off the line, unless
   * it is a prompt (`prompting`).
   */
  #fittedFooter(width: number): { notice?: string; hints: string } {
    const room = width - 2;
    const full = this.notice || this.#localNotice;
    const notice = full ? safeText(full) : '';
    const beside = (hints: string) => room - visibleWidth(hints) - visibleWidth(' · ');
    const parts = this.#hints().split(' · ');
    const kept = (part: string) => KEPT_HINTS.some(hint => part === hint || hint.split(' · ').includes(part));
    while (visibleWidth(parts.join(' · ')) > room - (notice ? visibleWidth(`${notice} · `) : 0)) {
      const drop = parts.findLastIndex(part => !kept(part));
      if (drop < 0) break;
      parts.splice(drop, 1);
    }
    const hints = parts.join(' · ');
    if (!notice || this.prompting) return { notice: notice || undefined, hints };
    const left = beside(hints);
    if (visibleWidth(notice) <= left) return { notice, hints };
    // Too little room to say anything readable: the keys matter more than a cut-off notice.
    if (left < 8) return { hints };
    return { notice: fitLine(notice, left), hints };
  }

  /** A press on the footer's way into or back from Neovim; `col` is 1-based. */
  #footerToggle(col: number, width: number): boolean {
    if (this.#domain !== 'mastra-code' || this.#focus !== 'content') return false;
    const label = this.#editing ? EDITOR_LEAVE : EDITOR_OPEN;
    const { notice, hints } = this.#fittedFooter(width);
    const at = hints.indexOf(label);
    if (at < 0) return false;
    const start = 2 + (notice ? visibleWidth(`${notice} · `) : 0) + visibleWidth(hints.slice(0, at));
    if (col < start || col >= start + visibleWidth(label)) return false;
    this.#showEditor(!this.#editing);
    return true;
  }

  /** Routes a mouse event using the last render's geometry. Rows and columns are 1-based. */
  mouse(event: TerminalMouseEvent, width: number, height: number): void {
    if (this.#overlay || this.env.shell.confirming) return;
    if (event.kind === 'press' && event.button === 0 && event.row === height && this.#footerToggle(event.col, width))
      return;
    const terminal =
      this.#domain === 'mastra-code'
        ? this.#editing
          ? this.#editor
          : this.#mastraCode
        : this.#domain === 'infrastructure'
          ? this.#infrastructure?.terminal
          : this.#threadEditor();
    if (terminal && event.col > railWidth(width)) {
      // As below: the body starts after the 3-line header, the pane after the section's title and rule.
      const bodyRow = event.row - 3;
      if (bodyRow < 0 || bodyRow >= height - 3) return;
      if (event.kind === 'press') this.#focus = 'content';
      terminal.mouse(event, bodyRow - 3, Math.max(0, event.col - railWidth(width) - 2));
      this.changed();
      return;
    }
    const wheel = event.kind === 'wheelUp' ? -1 : event.kind === 'wheelDown' ? 1 : 0;
    const press = event.kind === 'press' && event.button === 0;
    if (!wheel && !press) return;
    const row = event.row - 3;
    if (row < 0 || row >= height - 3) return;
    const sideWidth = railWidth(width);
    if (event.col <= sideWidth) {
      if (!press) return;
      const target = this.railTargets[row];
      if (!target) return;
      if (target.kind === 'project') this.searchProjects();
      else if (target.kind === 'organization') this.handlers.onSwitchOrganization();
      else this.#chooseEntry(target.index);
      this.changed();
      return;
    }
    const view = this.#content();
    if (!view) return;
    // The content pane sits after the rail and a space; its section starts under the 2-line title and a blank.
    let localRow = row - 3;
    const localCol = Math.max(0, event.col - sideWidth - 2);
    // An open agent sits under its tab row.
    const strip = this.#agents instanceof Workspace && this.#domain === 'agents' ? this.#strip : undefined;
    if (strip) {
      if (localRow === 0 && !wheel) {
        const hit = strip.find(item => localCol >= item.start && localCol < item.end);
        if (hit) this.#stripClick(hit.target);
        this.changed();
        return;
      }
      localRow--;
    }
    if (wheel) {
      if (view.wheel?.(wheel, localRow, localCol)) this.changed();
      return;
    }
    this.#focus = 'content';
    if (localRow >= 0) view.click?.(localRow, localCol);
    this.changed();
  }

  #stripClick(target: AgentStripTarget) {
    if (target.kind === 'tab') this.#leaveAgent(target.tab);
    else {
      const name = this.#agentTabs?.list.agents.find(agent => agent.id === target.id)?.name ?? target.id;
      this.#switchAgent(target.id, name);
    }
  }

  render(width: number, height: number, focused: boolean): string[] {
    const { theme } = this.env;
    const collapsed = width < 100;
    const bodyHeight = height - 3;
    const sideWidth = railWidth(width);
    const contentWidth = width - sideWidth - 2;
    const inner = contentWidth - 1;
    const contentActive = focused && this.#focus === 'content' && !this.#overlay && !this.env.shell.confirming;
    const domain = domains.find(item => item.id === this.#domain)!;
    const state = this.#environmentState;
    const environmentContext =
      state?.kind === 'error' || state?.kind === 'denied' || state?.kind === 'signed-out'
        ? ' · environments unavailable'
        : '';

    let content: string[];
    if (this.#overlay === 'palette' && this.#palette)
      content = this.#palette.render(theme, inner, bodyHeight, focused && !this.env.shell.confirming);
    else if (this.#overlay === 'help')
      content = [
        paint('Keyboard', { color: theme.accent, bold: true }),
        ...keyHelp.map(([keys, description]) =>
          fitLine(
            paint(keys!.padEnd(10), { color: theme.text }) + paint(description!, { color: theme.secondary }),
            inner,
          ),
        ),
      ];
    else {
      const sectionHeight = bodyHeight - 3;
      const view = this.#content();
      this.#strip = undefined;
      let section: string[];
      if (view instanceof Workspace) {
        const strip = agentStrip(theme, inner, this.#agentTabs?.list.agents ?? [], {
          id: view.agentId,
          name: view.agentName,
        });
        this.#strip = strip.targets;
        section = [strip.line, ...view.render(inner, Math.max(1, sectionHeight - 1), contentActive)];
      } else
        section = view
          ? view.render(inner, sectionHeight, contentActive)
          : stateView(theme, inner, {
              kind: 'not-implemented',
              message: `${domain.label} inspection is not part of this build yet. Nothing has been loaded, so this is not an empty result.`,
            }).slice(1);
      content = [
        ...block(
          sectionTitle(
            theme,
            inner,
            domain.label,
            scopeNote(this.#domain, this.#scope, this.#agents === this.#agentTabs ? this.#agentTabs?.tab : undefined),
          ),
          2,
        ),
        // A rule closes the page header, the way the Platform separates a page title from its content.
        rule(inner, theme.borderMuted),
        ...section,
      ];
    }
    const railView = rail(theme, {
      projects: this.handlers.projects(),
      organization: this.handlers.organization(),
      currentProjectName: this.projectName,
      domain: this.#domain,
      category: this.#infraCategory(),
      view: this.#tracesView(),
      sectionCursor: this.#sectionCursor,
      focus: focused && this.#focus === 'rail' && !this.#overlay ? 'sections' : undefined,
      collapsed,
      height: bodyHeight,
    });
    this.railTargets = railView.targets;
    const body = columns(
      [
        { lines: railView.lines, width: sideWidth },
        { lines: block(content, bodyHeight).map(line => ` ${line}`), width: contentWidth },
      ],
      bodyHeight,
    );
    const fitted = this.#fittedFooter(width);
    return [
      ...header(theme, width, this.projectName, `${scopeLabel(this.#scope)}${environmentContext}`),
      ...body,
      footer(theme, width, fitted.hints, fitted.notice),
    ];
  }

  override dispose(): void {
    this.#editor?.dispose();
    this.#mastraCode.dispose();
    if (this.#agents !== this.#agentTabs) this.#agents?.dispose();
    this.#agentTabs?.dispose();
    this.#traces?.dispose();
    this.#infrastructure?.dispose();
    this.#development?.dispose();
    this.#knowledge?.dispose();
    this.#connections?.dispose();
    this.#memory?.dispose();
    super.dispose();
  }
}
