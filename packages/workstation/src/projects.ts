import type { MastraProject } from '@mastra/platform';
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

export class Agents extends Screen {
  #revision = 0;
  #busy = false;
  readonly #picker: Picker;

  constructor(
    env: Env,
    private readonly project: MastraProject,
    private readonly onSelect: (id: string, options?: { configure?: boolean }) => void,
    private readonly onNew: () => void,
  ) {
    super(env);
    this.#picker = new Picker(
      'Managed agents',
      '↑↓ select · Enter open · type to filter · Ctrl+N new agent · Ctrl+E configure',
      '',
      {
        onSelect: choice => onSelect(choice.id),
        onCommand: value => void this.#command(value),
      },
    );
    this.#picker.state = { kind: 'loading', message: 'Loading agents…' };
    this.changed();
  }

  /** True while something is typed in the list's filter. */
  get filtering(): boolean {
    return this.#picker.filtering;
  }

  /** The agents from the last load that answered. */
  get agents(): readonly Choice[] {
    return this.#picker.items;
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
          picker.state = choices.length ? undefined : { kind: 'empty', message: 'No agents yet. Ctrl+N creates one.' };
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
      if (value === '/setup yes') {
        notice('Provisioning managed agents…');
        await this.project.setupAgents();
        this.#revision++;
        this.changed();
      } else notice(`${value} is not a command here; /setup yes enables managed agents.`);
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
    if (isKey(data, 'ctrl+n')) {
      this.onNew();
      return true;
    }
    if (isKey(data, 'ctrl+e')) {
      const choice = this.#picker.current;
      if (choice) this.onSelect(choice.id, { configure: true });
      return true;
    }
    const consumed = this.#picker.handleKey(data);
    if (consumed) this.env.invalidate();
    return consumed;
  }

  click(row: number): boolean {
    const consumed = this.#picker.click(row);
    if (consumed) this.env.invalidate();
    return consumed;
  }

  wheel(direction: 1 | -1): boolean {
    const consumed = this.#picker.wheel(direction);
    if (consumed) this.env.invalidate();
    return consumed;
  }
}
