import type { MastraPlatform, MastraProject } from '@mastra/platform';
import { errorState } from './components/chrome.js';
import type { ViewState } from './components/chrome.js';
import { isKey } from './components/keys.js';
import { Screen } from './components/screen.js';
import type { Env } from './components/screen.js';
import { describeError } from './conversation.js';
import { Picker } from './picker.js';
import type { Choice } from './picker.js';

function failed(error: unknown, items: Choice[]): ViewState {
  const state = errorState(error);
  return items.length ? { ...state, message: `${state.message} · Showing the last loaded list.` } : state;
}

export class Projects extends Screen {
  #revision = 0;
  readonly #picker: Picker;

  constructor(
    env: Env,
    private readonly platform: MastraPlatform,
    handlers: { onSelect: (project: Choice) => void; onTheme: () => void },
  ) {
    super(env);
    this.#picker = new Picker('Projects', 'Choose a project · /refresh · /theme', {
      onSelect: handlers.onSelect,
      onCommand: command => {
        if (command === '/refresh') this.#revision++;
        else if (command === '/theme') handlers.onTheme();
        else
          this.#picker.notice =
            '/refresh reloads projects · /theme switches light/dark · type to filter, Enter to open';
        this.changed();
      },
    });
    this.#picker.state = { kind: 'loading', message: 'Loading projects…' };
    this.changed();
  }

  protected override effects(): void {
    this.effect('load', [this.#revision, this.refreshes], () => {
      let disposed = false;
      const picker = this.#picker;
      picker.state = { kind: 'loading', message: 'Loading projects…' };
      void this.platform.projects
        .list()
        .then(projects => {
          if (disposed) return;
          picker.items = projects;
          picker.state = projects.length
            ? undefined
            : { kind: 'empty', message: 'No projects. Create one with mastra studio projects create.' };
          this.changed();
        })
        .catch(error => {
          if (disposed) return;
          picker.state = failed(error, picker.items);
          this.changed();
        });
      return () => {
        disposed = true;
      };
    });
  }

  render(width: number, height: number, focused: boolean): string[] {
    return this.#picker.render(this.env.theme, width, height, focused);
  }

  handleKey(data: string): boolean {
    const consumed = this.#picker.handleKey(data);
    if (consumed) this.env.invalidate();
    return consumed;
  }
}

export class Agents extends Screen {
  #revision = 0;
  #busy = false;
  readonly #picker: Picker;

  constructor(
    env: Env,
    private readonly project: MastraProject,
    private readonly onSelect: (id: string, options?: { configure?: boolean }) => void,
  ) {
    super(env);
    this.#picker = new Picker(
      'Managed agents',
      'Enter chat · Ctrl+E configure · /create Name | Instructions · /refresh',
      {
        onSelect: choice => onSelect(choice.id),
        onCommand: value => void this.#command(value),
      },
    );
    this.#picker.state = { kind: 'loading', message: 'Loading agents…' };
    this.changed();
  }

  protected override effects(): void {
    this.effect('load', [this.#revision, this.refreshes], () => {
      let disposed = false;
      const picker = this.#picker;
      picker.state = { kind: 'loading', message: 'Loading agents…' };
      void this.project
        .agentsSetupStatus()
        .then(async status => {
          if (disposed) return;
          if (status !== 'ready') {
            picker.items = [];
            picker.state = {
              kind: 'empty',
              message: `Managed agents are not set up (${status}). /setup yes enables them for this project.`,
            };
            this.changed();
            return;
          }
          const agents = await this.project.listAgents();
          if (disposed) return;
          const choices = Object.entries(agents).map(([id, agent]) => ({
            id,
            name: agent.name,
            description: agent.description ?? id,
          }));
          picker.items = choices;
          picker.state = choices.length
            ? undefined
            : { kind: 'empty', message: 'No agents yet. /create Name | Instructions' };
          this.changed();
        })
        .catch(error => {
          if (disposed) return;
          picker.state = failed(error, picker.items);
          this.changed();
        });
      return () => {
        disposed = true;
      };
    });
  }

  /** Opens afresh when returning from an agent: empty filter, loaded list visible while it reloads. */
  reload(): void {
    this.#picker.clear();
    this.#revision++;
    this.changed();
  }

  async #command(value: string) {
    if (this.#busy) return;
    this.#busy = true;
    const notice = (text: string) => {
      this.#picker.notice = text;
      this.changed();
    };
    try {
      if (value === '/refresh') {
        this.#revision++;
        this.changed();
      } else if (value === '/setup yes') {
        notice('Provisioning managed agents…');
        await this.project.setupAgents();
        this.#revision++;
        this.changed();
      } else if (value.startsWith('/create ')) {
        const separator = value.indexOf('|');
        const name = value.slice(8, separator).trim();
        const instructions = value.slice(separator + 1).trim();
        if (separator < 0 || !name || !instructions) throw new Error('Usage: /create Name | Instructions');
        notice('Creating agent…');
        const agent = await this.project.createAgent({ name, instructions });
        if (!this.disposed) this.onSelect(agent.id);
      } else notice('/create Name | Instructions · /setup yes · /refresh');
    } catch (error) {
      notice(describeError(error));
    } finally {
      this.#busy = false;
    }
  }

  render(width: number, height: number, focused: boolean): string[] {
    return this.#picker.render(this.env.theme, width, height, focused);
  }

  handleKey(data: string): boolean {
    if (isKey(data, 'ctrl+e')) {
      const choice = this.#picker.current;
      if (choice) this.onSelect(choice.id, { configure: true });
      return true;
    }
    const consumed = this.#picker.handleKey(data);
    if (consumed) this.env.invalidate();
    return consumed;
  }
}
