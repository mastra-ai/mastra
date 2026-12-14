import type { MastraProject, PlatformEnvironment } from '@mastra/platform';
import { errorState, footer, header, sectionTitle, stateView } from './components/chrome.js';
import type { ViewState } from './components/chrome.js';
import { isKey } from './components/keys.js';
import { Palette } from './components/palette.js';
import type { PaletteItem } from './components/palette.js';
import { rail, railWidth } from './components/rail.js';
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
  ['↑↓ / 1-7', 'Choose a section in the navigation rail'],
  ['Enter', 'Open the focused item'],
  ['Ctrl+A', 'Managed agents'],
  ['Ctrl+N', 'New conversation in the open agent'],
  ['Ctrl+R', 'Refresh the visible data'],
  ['Ctrl+P', 'Switch project'],
  ['Ctrl+Q', 'Quit (runs keep going on Platform)'],
];

export interface ProjectWorkspaceHandlers {
  onTheme: () => void;
  onProjects: () => void;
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
    private readonly projectName: string,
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

  #choose(next: DomainId, focusContent = true) {
    this.#domain = next;
    if (next === 'traces' && !this.#traces) this.#traces = new Traces(this.env, this.project, this.#scope);
    if (this.#traces) this.#traces.visible = next === 'traces';
    if (next === 'infrastructure' && !this.#infrastructure) {
      this.#infrastructure = new Infrastructure(this.env, this.project, this.#scope);
      this.#infrastructure.environments = this.#environments;
    }
    if (this.#infrastructure) this.#infrastructure.visible = next === 'infrastructure';
    if (next === 'development' && !this.#development) this.#development = new Development(this.env, this.project);
    if (this.#development) this.#development.visible = next === 'development';
    if (next === 'knowledge' && !this.#knowledge) this.#knowledge = new Knowledge(this.env, this.project);
    if (this.#knowledge) this.#knowledge.visible = next === 'knowledge';
    if (next === 'memory' && !this.#memory) this.#memory = new Memory(this.env, this.project);
    if (this.#memory) this.#memory.visible = next === 'memory';
    if (next === 'connections' && !this.#connections) this.#connections = new Connections(this.env, this.project);
    if (this.#connections) this.#connections.visible = next === 'connections';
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
      { id: 'projects', label: 'Switch project', hint: 'Ctrl+P', run: this.handlers.onProjects },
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
      else if (this.#focus === 'content' && !this.#content()?.handleKey(data)) this.#focus = 'rail';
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
    if (this.#focus === 'content') return this.#content()?.handleKey(data) ?? false;
    const index = domains.findIndex(item => item.id === this.#domain);
    const number = Number(data);
    if (isKey(data, 'up')) this.#choose(domains[Math.max(0, index - 1)]!.id, false);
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
          lines: rail(theme, this.#domain, focused && this.#focus === 'rail' && !this.#overlay, collapsed, bodyHeight),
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
