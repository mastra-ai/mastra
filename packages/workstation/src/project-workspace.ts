import type { MastraProject, PlatformEnvironment } from '@mastra/platform';
import { errorState, footer, header, sectionTitle, stateView } from './components/chrome.js';
import type { ViewState } from './components/chrome.js';
import { isKey } from './components/keys.js';
import { Palette } from './components/palette.js';
import type { PaletteItem } from './components/palette.js';
import { rail, railWidth } from './components/rail.js';
import type { ProjectList } from './components/rail.js';
import { Screen } from './components/screen.js';
import type { Env, View } from './components/screen.js';
import { block, columns, fitLine, paint } from './components/style.js';
import { domains, scopeLabel, scopeNote } from './navigation.js';
import type { DomainId, MemoryLink, TraceLink, WorkspaceScope } from './navigation.js';
import { Agents } from './projects.js';
import { Connections } from './screens/connections.js';
import { Development } from './screens/development.js';
import { Infrastructure } from './screens/infrastructure.js';
import { Knowledge } from './screens/knowledge.js';
import { Memory } from './screens/memory.js';
import { Traces } from './screens/traces.js';
import { Workspace } from './workspace.js';

type Focus = 'rail' | 'content';
type Overlay = 'palette' | 'help' | undefined;

const keyHelp = [
  ['Ctrl+K', 'Go to a section, environment, theme or help'],
  ['Tab', 'Next pane: chat → threads → navigation → content'],
  ['Esc', 'Cancel, close details, then return to navigation'],
  ['↑↓ / 1-7', 'Move through projects and sections in the rail'],
  ['Enter', 'Open the focused item'],
  ['Ctrl+A', 'Managed agents'],
  ['Ctrl+N', 'New conversation in the open agent'],
  ['Ctrl+R', 'Refresh the visible data'],
  ['Ctrl+P', 'Projects: ↑↓ then Enter switches; each keeps its place'],
  ['Ctrl+Q', 'Quit (runs keep going on Platform)'],
];

export interface ProjectWorkspaceHandlers {
  onTheme: () => void;
  /** Shows another project; this workspace is kept as it is. */
  onOpenProject: (projectId: string) => void;
  /** Every project the user can open, shared by all projects' rails. */
  projects: () => ProjectList;
}

/**
 * One project: header, navigation rail, the current section and a footer. Sections are created on
 * first visit and kept, so their selection, drafts and live threads survive navigation.
 */
export class ProjectWorkspace extends Screen {
  /** Shown in the footer while a guarded action waits for confirmation. */
  notice?: string;
  #domain: DomainId = 'agents';
  #focus: Focus = 'content';
  #railPart: 'projects' | 'sections' = 'sections';
  #projectCursor = 0;
  /** Where focus was before Ctrl+P, restored when this project is left so returning lands there. */
  #focusBeforeProjects: Focus = 'content';
  #active = true;
  #overlay: Overlay;
  #palette?: Palette;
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
  ) {
    super(env);
    this.#agents = this.#agentsView();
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

  #agentsView(options: { configure?: boolean } = {}): View {
    const agentId = this.#agentId;
    if (!agentId) {
      if (this.#agentList) this.#agentList.reload();
      else this.#agentList = new Agents(this.env, this.project, (id, options) => this.#openAgent(id, options));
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
      },
      options,
    );
  }

  #openAgent(agentId: string | undefined, options: { configure?: boolean } = {}) {
    if (agentId === this.#agentId) return;
    if (this.#agents !== this.#agentList) this.#agents?.dispose();
    this.#agentId = agentId;
    this.#agents = this.#agentsView(options);
    this.changed();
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
  }

  #choose(next: DomainId, focusContent = true) {
    this.#domain = next;
    this.#railPart = 'sections';
    if (next === 'traces' && !this.#traces) this.#traces = new Traces(this.env, this.project, this.#scope);
    if (next === 'infrastructure' && !this.#infrastructure) {
      this.#infrastructure = new Infrastructure(this.env, this.project, this.#scope);
      this.#infrastructure.environments = this.#environments;
    }
    if (next === 'development' && !this.#development) this.#development = new Development(this.env, this.project);
    if (next === 'knowledge' && !this.#knowledge) this.#knowledge = new Knowledge(this.env, this.project);
    if (next === 'memory' && !this.#memory) this.#memory = new Memory(this.env, this.project);
    if (next === 'connections' && !this.#connections) this.#connections = new Connections(this.env, this.project);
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
      ...domains.map((item, index) => ({
        id: `domain:${item.id}`,
        label: item.label,
        hint: `section ${index + 1}`,
        run: () => this.#choose(item.id),
      })),
      {
        id: 'scope:project',
        label: 'Project-wide',
        hint: scope.environmentId ? 'scope' : 'scope · current',
        run: () => {
          this.#setScope({});
          close();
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
    return undefined;
  }

  handleKey(data: string): boolean {
    const shell = this.env.shell;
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
    if (isKey(data, 'ctrl+k')) {
      this.#overlay = this.#overlay === 'palette' ? undefined : 'palette';
      if (this.#overlay === 'palette') this.#palette = new Palette(() => this.#paletteItems());
      this.changed();
      return true;
    }
    if (isKey(data, 'escape')) {
      if (this.#overlay) this.#overlay = undefined;
      else if (this.#focus === 'content' && !this.#content()?.handleKey(data)) {
        this.#focus = 'rail';
        this.#railPart = 'sections';
      } else if (this.#focus === 'rail' && this.#railPart === 'projects') this.#railPart = 'sections';
      this.changed();
      return true;
    }
    if (isKey(data, 'tab')) {
      if (this.#overlay) return true;
      if (this.#focus === 'rail') this.#focus = 'content';
      else if (!this.#content()?.handleKey(data)) this.#focus = 'rail';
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
    const index = domains.findIndex(item => item.id === this.#domain);
    const number = Number(data);
    if (this.#railPart === 'projects') {
      this.#projectCursor = Math.min(this.#projectCursor, Math.max(0, projects.length - 1));
      if (isKey(data, 'up')) this.#projectCursor = Math.max(0, this.#projectCursor - 1);
      // Past the last project the cursor moves onto the sections, without changing the section.
      else if (isKey(data, 'down'))
        if (this.#projectCursor < projects.length - 1) this.#projectCursor++;
        else this.#railPart = 'sections';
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
      if (index === 0 && projects.length) {
        this.#railPart = 'projects';
        this.#projectCursor = projects.length - 1;
      } else this.#choose(domains[Math.max(0, index - 1)]!.id, false);
    else if (isKey(data, 'down')) this.#choose(domains[Math.min(domains.length - 1, index + 1)]!.id, false);
    else if (/^[1-9]$/.test(data) && number <= domains.length) this.#choose(domains[number - 1]!.id, false);
    else if (isKey(data, 'enter')) this.#focus = 'content';
    else if (data === '?') this.#overlay = 'help';
    else return false;
    this.changed();
    return true;
  }

  #hints(): string {
    if (this.#overlay) return 'Esc close';
    if (this.#focus === 'rail' && this.#railPart === 'projects')
      return '↑↓ project · Enter switch project · 1-7 section · Tab content · Ctrl+K go to · Ctrl+Q quit';
    if (this.#focus === 'rail')
      return '↑↓/1-7 section · Enter open · Tab content · Ctrl+K go to · ? help · Ctrl+P projects · Ctrl+Q quit';
    if (this.#domain === 'agents' && this.#agents instanceof Workspace && this.#agents.configuring)
      return 'Esc back to chat · Ctrl+A agents · Ctrl+K go to · Ctrl+Q quit';
    if (this.#domain === 'agents' && this.#agentId)
      return 'Enter send · Tab threads · Ctrl+N new thread · Ctrl+A agents · Esc navigation · Ctrl+K go to';
    if (this.#domain === 'agents')
      return 'Type to filter · Enter open · Esc navigation · Ctrl+K go to · Ctrl+R refresh · Ctrl+Q quit';
    if (['traces', 'infrastructure', 'development', 'knowledge', 'memory', 'connections'].includes(this.#domain))
      return 'Esc back · Ctrl+K go to · Ctrl+R refresh · Ctrl+P projects · Ctrl+Q quit';
    return 'Esc navigation · Ctrl+K go to · Ctrl+R refresh · Ctrl+Q quit';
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
        '',
        ...section,
      ];
    }
    const body = columns(
      [
        {
          lines: rail(theme, {
            projects: this.handlers.projects(),
            currentProject: this.projectId,
            projectCursor: this.#projectCursor,
            domain: this.#domain,
            focus: focused && this.#focus === 'rail' && !this.#overlay ? this.#railPart : undefined,
            collapsed,
            height: bodyHeight,
          }),
          width: sideWidth,
        },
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

  override dispose(): void {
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
