import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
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
import { sshEditorConnect } from './editor/ssh.js';
import type { TerminalMouseEvent } from './mastracode/sgr.js';
import { domains, railEntries, scopeLabel, scopeNote } from './navigation.js';
import type { DomainId, InfrastructureCategory, MemoryLink, TraceLink, WorkspaceScope } from './navigation.js';
import { Agents } from './projects.js';
import { Assistant } from './screens/assistant.js';
import type { AssistantGatewayOptions } from './screens/assistant.js';
import { Connections } from './screens/connections.js';
import { Development } from './screens/development.js';
import { EditorView } from './screens/editor.js';
import { FAILURE_SCAN, FleetView } from './screens/fleet.js';
import { Infrastructure } from './screens/infrastructure.js';
import { Knowledge } from './screens/knowledge.js';
import { Memory } from './screens/memory.js';
import { Traces } from './screens/traces.js';
import { Workspace } from './workspace.js';

type Focus = 'rail' | 'content';

const EDITOR_ENTER = 'Ctrl+E editor';
const EDITOR_LEAVE = 'Ctrl+\\ back to thread';
/** Every footer ends with these, so they are where the eye expects them from any section. */
const GLOBAL_KEYS = 'Ctrl+K go to · Ctrl+Q quit';
type Overlay = 'palette' | 'help' | undefined;

const keyHelp = [
  [
    'Ctrl+K',
    'Go to a section, agent, environment, project, theme or help, or sign in; opens on your last jump from here',
  ],
  ['Tab', 'Next pane: chat → threads → navigation → content'],
  ['Esc', 'Back out one level: cancel, close details, then return to navigation'],
  ['↑↓', 'Move through projects and sections in the rail'],
  ['Enter', 'Open the highlighted item'],
  ['1–9', 'From the rail, open the nth section'],
  ['?', 'From the rail, this help'],
  ['Mouse', 'Click to select and open; the wheel moves lists and scrolls details'],
  ['Ctrl+E', 'In Workstation, Neovim in the coding sandbox (Ctrl+\\ returns); on an agent, its configuration'],
  ['Ctrl+D', 'Diff what the latest coding run changed, in the editor'],
  ['Ctrl+A', 'Open the managed agent list'],
  ['Ctrl+N', 'New thread with the open agent; in the agent list, a new agent'],
  ['Ctrl+T', 'The open agent’s schedules: recurring work on a cadence'],
  ['Ctrl+O', 'In Workstation, open the thread of the latest delegation'],
  ['f', 'In Traces or Fleet, have Operator diagnose the failed trace or agent'],
  ['Ctrl+R', 'Refresh the visible data'],
  ['Ctrl+P', 'Projects: ↑↓ then Enter switches; each keeps its place'],
  ['Ctrl+Q', 'Quit: agent runs keep going on Platform; a coding run is stopped'],
];

export interface ProjectWorkspaceHandlers {
  onTheme: () => void;
  /** Shows another project; this workspace is kept as it is. */
  onOpenProject: (projectId: string) => void;
  /** Every project the user can open, shared by all projects' rails. */
  projects: () => ProjectList;
  /** The organization's name for the rail, once known. */
  organization: () => string | undefined;
  /** The signed-in person's name for Operator's welcome, when the launcher knows it. */
  userName?: string;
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
  #domain: DomainId = 'assistant';
  #focus: Focus = 'content';
  #railPart: 'projects' | 'sections' = 'sections';
  #projectCursor = 0;
  /** Index into `railEntries` the rail cursor sits on while the sections part has focus. */
  #sectionCursor = 0;
  /** What each rail row targets in the last render, so clicks can land on projects and sections. */
  railTargets: (RailTarget | undefined)[] = [];
  /** Where focus was before Ctrl+P, restored when this project is left so returning lands there. */
  #focusBeforeProjects: Focus = 'content';
  #active = true;
  #overlay: Overlay;
  #palette?: Palette;
  /** Per section, the palette item last run from it. */
  readonly #lastJump = new Map<string, string>();
  #scope: WorkspaceScope = {};
  #environments: PlatformEnvironment[] = [];
  #environmentState?: ViewState = { kind: 'loading', message: 'Loading environments…' };
  #localNotice = '';
  #agentId?: string;
  #agents?: View;
  /** Kept between agents, so returning shows the list at once while it reloads. */
  #agentList?: Agents;
  #traces?: Traces;
  #infrastructure?: Infrastructure;
  #development?: Development;
  #knowledge?: Knowledge;
  #connections?: Connections;
  #memory?: Memory;
  #assistant?: Assistant;
  #fleet?: FleetView;
  #editor?: EditorView;
  /** The Workstation section shows the editor instead of the thread. */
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
    private readonly assistantGateway: AssistantGatewayOptions = {},
  ) {
    super(env);
    this.#agents = this.#agentsView();
    // The Workstation section is the default view, so it exists before the first render.
    this.#assistant = this.#assistantView();
    this.changed();
  }

  #assistantView(): Assistant {
    return new Assistant(
      this.env,
      this.project,
      this.projectId,
      this.assistantGateway,
      {
        resourceId: this.resourceId,
        onOpenThread: (agentId, threadId) => {
          this.#choose('agents');
          this.#openAgent(agentId, { threadId });
        },
      },
      { userName: this.handlers.userName, organization: this.handlers.organization, project: () => this.projectName },
    );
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
          this.#environmentState = items.length
            ? undefined
            : { kind: 'empty', message: 'This project has no environments.' };
          this.changed();
        })
        .catch(error => {
          if (disposed) return;
          this.#environmentState = errorState(error);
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

  #agentsView(options: { configure?: boolean; threadId?: string } = {}): View {
    const agentId = this.#agentId;
    if (!agentId) {
      if (this.#agentList) this.#agentList.reload();
      else
        this.#agentList = new Agents(
          this.env,
          this.project,
          (id, options) => this.#openAgent(id, options),
          () => this.#newAgent(),
        );
      return this.#agentList;
    }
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
      },
      options,
    );
  }

  #openAgent(agentId: string | undefined, options: { configure?: boolean; threadId?: string } = {}) {
    if (agentId === this.#agentId) {
      if (options.threadId && this.#agents instanceof Workspace) this.#agents.openThread(options.threadId);
      return;
    }
    if (this.#agents !== this.#agentList) this.#agents?.dispose();
    this.#agentId = agentId;
    this.#agents = this.#agentsView(options);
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
          this.#agentList?.reload();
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
    this.#choose('traces');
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
    if (!active && this.#focus === 'rail' && this.#railPart === 'projects') {
      this.#focus = this.#focusBeforeProjects;
      this.#railPart = 'sections';
    }
    this.#syncVisible();
    this.changed();
  }

  get active(): boolean {
    return this.#active;
  }

  /** Ctrl+P: puts the cursor on this project in the rail's project list. */
  focusProjects() {
    this.#overlay = undefined;
    if (this.#railPart !== 'projects' || this.#focus !== 'rail') this.#focusBeforeProjects = this.#focus;
    this.#focus = 'rail';
    this.#railPart = 'projects';
    this.#projectCursor = Math.max(
      0,
      this.handlers.projects().items.findIndex(item => item.id === this.projectId),
    );
    this.changed();
  }

  #syncVisible() {
    const shown = (domain: DomainId) => this.#active && this.#domain === domain;
    if (this.#traces) this.#traces.visible = shown('traces');
    if (this.#infrastructure) this.#infrastructure.visible = shown('infrastructure');
    if (this.#development) this.#development.visible = shown('development');
    if (this.#knowledge) this.#knowledge.visible = shown('knowledge');
    if (this.#memory) this.#memory.visible = shown('memory');
    if (this.#connections) this.#connections.visible = shown('connections');
    if (this.#fleet) this.#fleet.visible = shown('fleet');
  }

  /** The infrastructure category on screen, used to highlight the matching rail entry. */
  #infraCategory(): InfrastructureCategory | undefined {
    return this.#domain === 'infrastructure' ? this.#infrastructure?.category : undefined;
  }

  /** Opens the rail entry at `index`: its domain and, for infrastructure, its category. */
  #chooseEntry(index: number) {
    const entry = railEntries[index];
    if (entry) this.#choose(entry.domain, true, entry.category);
  }

  #choose(next: DomainId, focusContent = true, category?: InfrastructureCategory) {
    this.#domain = next;
    this.#railPart = 'sections';
    if (next === 'traces' && !this.#traces)
      this.#traces = new Traces(this.env, this.project, this.#scope, trace =>
        this.#diagnose(
          // The trace id alone: span names are telemetry, so they reach the model only through the
          // diagnosis tools, which redact what they read.
          `Diagnose trace ${trace.traceId}: why did it fail?`,
          `Enter asks Operator to diagnose ${trace.traceId}; its diagnosis tools only read.`,
        ),
      );
    if (next === 'infrastructure' && !this.#infrastructure) {
      this.#infrastructure = new Infrastructure(this.env, this.project, this.#scope);
      this.#infrastructure.environments = this.#environments;
    }
    if (next === 'development' && !this.#development) this.#development = new Development(this.env, this.project);
    if (next === 'knowledge' && !this.#knowledge) this.#knowledge = new Knowledge(this.env, this.project);
    if (next === 'memory' && !this.#memory) this.#memory = new Memory(this.env, this.project);
    if (next === 'connections' && !this.#connections) this.#connections = new Connections(this.env, this.project);
    if (next === 'assistant' && !this.#assistant) this.#assistant = this.#assistantView();
    if (next === 'fleet' && !this.#fleet)
      this.#fleet = new FleetView(this.env, this.project, this.resourceId, {
        onOpenAgent: agentId => {
          this.#choose('agents');
          this.#openAgent(agentId);
        },
        onOpenThread: (agentId, threadId) => {
          this.#choose('agents');
          this.#openAgent(agentId, { threadId });
        },
        onOpenOperator: () => this.#choose('assistant'),
        onDiagnose: agent =>
          this.#diagnose(
            `Diagnose agent ${agent.id}: why have its runs failed in the last 24 hours?`,
            agent.uncounted
              ? `${agent.name} has none of the project's ${FAILURE_SCAN} newest failed runs; Enter asks Operator to read its own. Its diagnosis tools only read.`
              : `Enter asks Operator to diagnose ${agent.name}; its diagnosis tools only read.`,
          ),
        openDialog: options => this.handlers.openDialog(options),
        codingRuns: () => this.#assistant?.codingRuns ?? [],
      });
    if (category && this.#infrastructure) this.#infrastructure.show(category);
    this.#sectionCursor = Math.max(0, currentEntryIndex(next, this.#infraCategory()));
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
            id: `entry:${item.domain}${item.category ? `:${item.category}` : ''}`,
            label: item.label,
            hint: group.toLowerCase(),
            run: () => this.#chooseEntry(index),
          });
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
      ...(this.#agentList?.agents ?? []).map(agent => ({
        id: `agent:${agent.id}`,
        label: `Agent: ${agent.name}`,
        hint: agent.id === this.#agentId ? 'agents · open' : 'agents',
        run: () => {
          close();
          this.#choose('agents');
          this.#openAgent(agent.id);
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
        id: 'sign-in',
        label: 'Sign in…',
        hint: 'account · browser',
        run: () => {
          close();
          this.handlers.onSignIn();
        },
      },
      {
        id: 'project:new',
        label: 'New project…',
        hint: 'workspace',
        run: () => {
          close();
          this.handlers.onNewProject();
        },
      },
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
    ];
  }

  #content(): View | undefined {
    if (this.#domain === 'agents') return this.#agents;
    if (this.#domain === 'traces') return this.#traces;
    if (this.#domain === 'infrastructure') return this.#infrastructure;
    if (this.#domain === 'development') return this.#development;
    if (this.#domain === 'knowledge') return this.#knowledge;
    if (this.#domain === 'memory') return this.#memory;
    if (this.#domain === 'connections') return this.#connections;
    if (this.#domain === 'fleet') return this.#fleet;
    if (this.#domain === 'assistant') return this.#editing ? this.#editor : this.#assistant;
    return undefined;
  }

  /** See `EditorView.settleUnsaved`. */
  settleUnsaved(): Promise<void> | undefined {
    return this.#editor?.settleUnsaved();
  }

  /** The editor has focus: every key but the one back to the thread goes to Neovim. */
  get capturesKeys(): boolean {
    return (
      this.#domain === 'assistant' &&
      this.#editing &&
      this.#focus === 'content' &&
      !this.#overlay &&
      !this.env.shell.confirming
    );
  }

  #editorView(): EditorView {
    if (this.#editor) return this.#editor;
    const host = (this.#assistant ??= this.#assistantView()).codingHost();
    const options = this.assistantGateway.coding?.editor ?? {};
    const sandboxes = this.project.sandboxes;
    this.#editor = new EditorView(this.env, {
      workspace: onStep => host.workspace(onStep),
      runDirectory: () => host.runDirectory,
      onFileEdited: listener => host.onFileEdited(listener),
      exec: sandboxId => async (command, execOptions) => {
        const { exitCode, stdout, stderr } = await sandboxes.exec(sandboxId, command, execOptions);
        return { exitCode, stdout, stderr };
      },
      connect:
        options.connect ??
        sshEditorConnect({
          dir: options.sshDir ?? join(tmpdir(), `mastra-workstation-ssh-${userInfo().username}`),
          lease: (sandboxId, publicKey, signal) =>
            sandboxes.createSshLease(sandboxId, { publicKey, ...(signal ? { signal } : {}) }),
        }),
      ...(options.nvim ? { nvim: options.nvim } : {}),
    });
    return this.#editor;
  }

  /** Opens the Workstation thread with a diagnosis prompt ready to send. */
  #diagnose(prompt: string, notice: string) {
    this.#editing = false;
    this.#choose('assistant');
    this.#assistant!.prefill(prompt, notice);
  }

  /** Shows the editor in the Workstation section (opening Neovim, or a diff, the first time) or the thread. */
  #showEditor(show: boolean, diff = false) {
    this.#choose('assistant');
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
      if (isKey(data, 'ctrl+\\')) this.#showEditor(false);
      else this.#editor?.handleKey(data);
      return true;
    }
    // The guard owns confirmation, so Ctrl+A must reach it while one is pending.
    if (isKey(data, 'ctrl+a')) {
      const leave = () => {
        this.#openAgent(undefined);
        this.#choose('agents');
      };
      if (this.#agentId) shell.guard('a', 'return to agents', leave);
      else leave();
      return true;
    }
    if (shell.confirming) return false;
    if (isKey(data, 'ctrl+e') && this.#domain === 'assistant' && !this.#overlay) {
      this.#showEditor(true);
      return true;
    }
    if (isKey(data, 'ctrl+d') && this.#domain === 'assistant' && !this.#editing && !this.#overlay) {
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
        this.#railPart = 'sections';
        this.#sectionCursor = Math.max(0, currentEntryIndex(this.#domain, this.#infraCategory()));
      } else if (this.#focus === 'rail' && this.#railPart === 'projects') this.#railPart = 'sections';
      this.changed();
      return true;
    }
    if (isKey(data, 'tab')) {
      if (this.#overlay) return true;
      if (this.#focus === 'rail') this.#focus = 'content';
      else if (!this.#content()?.handleKey(data)) {
        this.#focus = 'rail';
        this.#sectionCursor = Math.max(0, currentEntryIndex(this.#domain, this.#infraCategory()));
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
    const projects = this.handlers.projects().items;
    const number = Number(data);
    if (this.#railPart === 'projects') {
      this.#projectCursor = Math.min(this.#projectCursor, Math.max(0, projects.length - 1));
      if (isKey(data, 'up')) this.#projectCursor = Math.max(0, this.#projectCursor - 1);
      // Past the last project the cursor moves onto the sections, without changing the section.
      else if (isKey(data, 'down'))
        if (this.#projectCursor < projects.length - 1) this.#projectCursor++;
        else {
          this.#railPart = 'sections';
          this.#sectionCursor = 0;
        }
      else if (isKey(data, 'enter')) {
        const target = projects[this.#projectCursor];
        if (!target || target.id === this.projectId) this.#railPart = 'sections';
        else this.handlers.onOpenProject(target.id);
      } else if (/^[1-9]$/.test(data) && number <= domains.length) this.#choose(domains[number - 1]!.id, false);
      else if (data === '?') this.#overlay = 'help';
      else return false;
      this.changed();
      return true;
    }
    if (isKey(data, 'up'))
      if (this.#sectionCursor === 0 && projects.length) {
        this.#railPart = 'projects';
        this.#projectCursor = projects.length - 1;
      } else this.#sectionCursor = Math.max(0, this.#sectionCursor - 1);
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
    if (this.#focus === 'rail' && this.#railPart === 'projects')
      return `↑↓ project · Enter switch project · Tab content · ${GLOBAL_KEYS}`;
    if (this.#focus === 'rail') return `↑↓ move · Enter open · Tab content · ? help · Ctrl+P projects · ${GLOBAL_KEYS}`;
    if (this.#domain === 'agents' && this.#agents instanceof Workspace && this.#agents.configuring)
      return `Ctrl+A agents · ${GLOBAL_KEYS}`;
    if (this.#domain === 'agents' && this.#agents instanceof Workspace && this.#agents.scheduling)
      return `Ctrl+A agents · Ctrl+R refresh · ${GLOBAL_KEYS}`;
    if (this.#domain === 'agents' && this.#agentId)
      return `Tab threads · Ctrl+N new thread · Ctrl+T schedules · Ctrl+A agents · Esc navigation · ${GLOBAL_KEYS}`;
    if (this.#domain === 'agents') return `Esc navigation · Ctrl+R refresh · ${GLOBAL_KEYS}`;
    if (this.#domain === 'fleet')
      return `Tab agents/activity · Enter open · d delegate · f diagnose · Esc navigation · Ctrl+R refresh · ${GLOBAL_KEYS}`;
    if (['traces', 'infrastructure', 'development', 'knowledge', 'memory', 'connections'].includes(this.#domain))
      return `Ctrl+R refresh · ${GLOBAL_KEYS}`;
    // Neovim takes Ctrl+K; only the toggle and quit stay the Workstation's.
    if (this.#editing) return `${EDITOR_LEAVE} · Ctrl+Q quit`;
    return `${EDITOR_ENTER} · Ctrl+D diff last run · ${this.#assistant?.escape ?? 'Esc navigation'} · Ctrl+R refresh · ${GLOBAL_KEYS}`;
  }

  /** A press on the footer's editor toggle; `col` is 1-based. */
  #footerToggle(col: number): boolean {
    if (this.#domain !== 'assistant' || this.#focus !== 'content') return false;
    const label = this.#editing ? EDITOR_LEAVE : EDITOR_ENTER;
    const hints = this.#hints();
    const at = hints.indexOf(label);
    if (at < 0) return false;
    const notice = this.notice || this.#localNotice;
    const start = 2 + (notice ? visibleWidth(`${safeText(notice)} · `) : 0) + visibleWidth(hints.slice(0, at));
    if (col < start || col >= start + visibleWidth(label)) return false;
    this.#showEditor(!this.#editing);
    return true;
  }

  /** Routes a mouse event using the last render's geometry. Rows and columns are 1-based. */
  mouse(event: TerminalMouseEvent, width: number, height: number): void {
    if (this.#overlay || this.env.shell.confirming) return;
    if (event.kind === 'press' && event.button === 0 && event.row === height && this.#footerToggle(event.col)) return;
    if (this.#domain === 'assistant' && this.#editing && this.#editor && event.col > railWidth(width)) {
      // As below: the body starts after the 3-line header, the editor after the section's title and rule.
      const bodyRow = event.row - 3;
      if (bodyRow < 0 || bodyRow >= height - 3) return;
      if (event.kind === 'press') this.#focus = 'content';
      this.#editor.mouse(event, bodyRow - 3, Math.max(0, event.col - railWidth(width) - 2));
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
      if (target.kind === 'project') {
        this.#focus = 'rail';
        this.#railPart = 'projects';
        this.#projectCursor = target.index;
        const project = this.handlers.projects().items[target.index];
        if (project && project.id !== this.projectId) this.handlers.onOpenProject(project.id);
      } else if (target.kind === 'organization') this.handlers.onSwitchOrganization();
      else if (target.kind === 'new-project') this.handlers.onNewProject();
      else this.#chooseEntry(target.index);
      this.changed();
      return;
    }
    const view = this.#content();
    if (!view) return;
    // The content pane sits after the rail and a space; its section starts under the 2-line title and a blank.
    const localRow = row - 3;
    const localCol = Math.max(0, event.col - sideWidth - 2);
    if (wheel) {
      if (view.wheel?.(wheel, localRow, localCol)) this.changed();
      return;
    }
    this.#focus = 'content';
    if (localRow >= 0) view.click?.(localRow, localCol);
    this.changed();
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
      const section = view
        ? view.render(inner, sectionHeight, contentActive)
        : stateView(theme, inner, {
            kind: 'not-implemented',
            message: `${domain.label} inspection is not part of this build yet. Nothing has been loaded, so this is not an empty result.`,
          }).slice(1);
      content = [
        ...block(sectionTitle(theme, inner, domain.label, scopeNote(this.#domain, this.#scope)), 2),
        // A rule closes the page header, the way the Platform separates a page title from its content.
        rule(inner, theme.borderMuted),
        ...section,
      ];
    }
    const railView = rail(theme, {
      projects: this.handlers.projects(),
      organization: this.handlers.organization(),
      currentProject: this.projectId,
      projectCursor: this.#projectCursor,
      domain: this.#domain,
      category: this.#infraCategory(),
      sectionCursor: this.#sectionCursor,
      focus: focused && this.#focus === 'rail' && !this.#overlay ? this.#railPart : undefined,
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
    return [
      ...header(theme, width, this.projectName, `${scopeLabel(this.#scope)}${environmentContext}`),
      ...body,
      footer(theme, width, this.#hints(), this.notice || this.#localNotice),
    ];
  }

  /** Resolves once the project's coding run, if any, has stopped. */
  stopCoding(): Promise<void> {
    return this.#assistant?.stopCoding() ?? Promise.resolve();
  }

  /** Stops following the project's coding run without stopping it, for closing the app. */
  detachCoding(): void {
    this.#assistant?.detachCoding();
  }

  override dispose(): void {
    this.#editor?.dispose();
    this.#assistant?.dispose();
    if (this.#agents !== this.#agentList) this.#agents?.dispose();
    this.#agentList?.dispose();
    this.#traces?.dispose();
    this.#infrastructure?.dispose();
    this.#development?.dispose();
    this.#knowledge?.dispose();
    this.#connections?.dispose();
    this.#memory?.dispose();
    super.dispose();
  }
}
