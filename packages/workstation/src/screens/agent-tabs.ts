import { visibleWidth } from '@earendil-works/pi-tui';
import { isKey } from '../components/keys.js';
import type { Env, View } from '../components/screen.js';
import { fitLine, paint } from '../components/style.js';
import { safeText } from '../conversation.js';
import type { Choice } from '../picker.js';
import type { Agents } from '../projects.js';
import type { Theme } from '../theme.js';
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

/** What a click on the open agent's tab row does: back to a tab, or over to another agent. */
export type AgentStripTarget = { kind: 'tab'; tab: AgentTab } | { kind: 'agent'; id: string };

/**
 * The tab row above an open agent: the list and Fleet tabs, then every agent, the open one
 * highlighted, so another agent is one click away. Returns the line and where each label sits.
 */
export function agentStrip(
  theme: Theme,
  width: number,
  agents: readonly Choice[],
  open: { id: string; name?: string },
): { line: string; targets: { start: number; end: number; target: AgentStripTarget }[] } {
  const listed = agents.some(agent => agent.id === open.id)
    ? agents
    : [...agents, { id: open.id, name: open.name ?? 'This agent' }];
  const items: { label: string; target: AgentStripTarget; current: boolean }[] = [
    ...TABS.map(tab => ({ label: ` ${tab.label} `, target: { kind: 'tab', tab: tab.id } as const, current: false })),
    ...listed.map(agent => ({
      label: ` ${safeText(agent.name || agent.id)} `,
      target: { kind: 'agent', id: agent.id } as const,
      current: agent.id === open.id,
    })),
  ];
  const separator = paint('│', { color: theme.borderMuted });
  const targets: { start: number; end: number; target: AgentStripTarget }[] = [];
  let line = '';
  let position = 0;
  items.forEach((item, index) => {
    if (index === TABS.length) {
      line += separator;
      position += 1;
    }
    const size = visibleWidth(item.label);
    if (position + size <= width) targets.push({ start: position, end: position + size, target: item.target });
    line += item.current
      ? paint(item.label, { color: theme.accent, background: theme.selectedBackground, bold: true })
      : paint(item.label, { color: theme.secondary });
    position += size;
  });
  return { line: fitLine(line, width), targets };
}
