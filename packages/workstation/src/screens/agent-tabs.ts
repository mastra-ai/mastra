import { isKey } from '../components/keys.js';
import type { Env, View } from '../components/screen.js';
import { fitLine, paint } from '../components/style.js';
import type { Agents } from '../projects.js';
import type { FleetView } from './fleet.js';

export type AgentTab = 'list' | 'fleet';

const TABS: readonly { id: AgentTab; label: string }[] = [
  { id: 'list', label: 'Agents' },
  { id: 'fleet', label: 'Fleet' },
];

/**
 * The Agents section's two tabs: the managed agents list and Fleet, their status and activity.
 * ←→ switch tabs (in the list only while nothing is typed in its filter). Fleet is built on first
 * view and reads only while its tab is on screen.
 */
export class AgentTabs implements View {
  #tab: AgentTab = 'list';
  #fleet?: FleetView;
  #visible = false;

  constructor(
    private readonly env: Env,
    readonly list: Agents,
    private readonly createFleet: () => FleetView,
  ) {}

  get tab(): AgentTab {
    return this.#tab;
  }

  /** False while another section or an agent is shown, so Fleet stops polling. */
  set visible(visible: boolean) {
    this.#visible = visible;
    this.#syncFleet();
  }

  show(tab: AgentTab): void {
    this.#tab = tab;
    if (tab === 'fleet' && !this.#fleet) this.#fleet = this.createFleet();
    this.#syncFleet();
    this.env.invalidate();
  }

  #syncFleet() {
    if (this.#fleet) this.#fleet.visible = this.#visible && this.#tab === 'fleet';
  }

  #current(): View {
    return this.#tab === 'fleet' && this.#fleet ? this.#fleet : this.list;
  }

  render(width: number, height: number, focused: boolean): string[] {
    const { theme } = this.env;
    const tabs = TABS.map(item =>
      item.id === this.#tab
        ? paint(` ${item.label} `, { color: theme.accent, background: theme.selectedBackground, bold: true })
        : paint(` ${item.label} `, { color: theme.secondary }),
    ).join('');
    return [fitLine(tabs, width), ...this.#current().render(width, Math.max(1, height - 1), focused)];
  }

  handleKey(data: string): boolean {
    if ((isKey(data, 'left') || isKey(data, 'right')) && (this.#tab === 'fleet' || !this.list.filtering)) {
      const next = isKey(data, 'right') ? 'fleet' : 'list';
      if (next !== this.#tab) this.show(next);
      return true;
    }
    return this.#current().handleKey(data);
  }

  click(row: number, col: number): boolean {
    if (row === 0) {
      let position = 0;
      for (const item of TABS) {
        position += item.label.length + 2;
        if (col < position) {
          if (item.id !== this.#tab) this.show(item.id);
          return true;
        }
      }
      return false;
    }
    return this.#current().click?.(row - 1, col) ?? false;
  }

  wheel(direction: 1 | -1, row: number, col: number): boolean {
    return this.#current().wheel?.(direction, row - 1, col) ?? false;
  }

  dispose(): void {
    this.list.dispose();
    this.#fleet?.dispose();
  }
}
