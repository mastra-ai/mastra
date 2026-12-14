import { safeText } from '../conversation.js';
import { domains } from '../navigation.js';
import type { DomainId } from '../navigation.js';
import type { Theme } from '../theme.js';
import { stateLabels } from './chrome.js';
import type { ViewState } from './chrome.js';
import { fitLine, paint } from './style.js';

const EXPANDED_WIDTH = 22;

export function railWidth(columns: number): number {
  return columns < 100 ? 5 : EXPANDED_WIDTH;
}

/** Every project the user can open, shown above the sections in every project's rail. */
export interface ProjectList {
  readonly items: readonly { id: string; name: string }[];
  /** Why `items` is empty or may be out of date; absent once a load succeeds with projects. */
  readonly state?: ViewState;
}

export interface RailOptions {
  projects: ProjectList;
  currentProject: string;
  /** Index into `projects.items` highlighted while the projects part has focus. */
  projectCursor: number;
  domain: DomainId;
  /** Which part of the rail has keyboard focus, if any. */
  focus?: 'projects' | 'sections';
  collapsed: boolean;
  height: number;
}

/** Window of `count` rows out of `total`, keeping `index` in view. */
function windowAround(index: number, total: number, count: number): [number, number] {
  if (total <= count) return [0, total];
  const start = Math.max(0, Math.min(index - Math.floor(count / 2), total - count));
  return [start, start + count];
}

/**
 * Persistent navigation: the user's projects, then the current project's sections. Collapses to
 * initials and numbered section initials on narrow terminals.
 */
export function rail(theme: Theme, options: RailOptions): string[] {
  const { projects, currentProject, projectCursor, domain, focus, collapsed, height } = options;
  const width = collapsed ? 5 : EXPANDED_WIDTH;
  const inner = width - 3;
  const border = paint('│', { color: focus ? theme.accent : theme.borderMuted });
  const item = (label: string, current: boolean, highlighted: boolean) =>
    paint(fitLine(label, inner, highlighted), {
      color: current ? theme.accent : theme.secondary,
      background: highlighted ? theme.selectedBackground : undefined,
      bold: current,
    });
  const heading = (label: string) => paint(fitLine(label, inner), { color: theme.muted });

  const sections = domains.map((entry, index) => {
    const current = entry.id === domain;
    const label = collapsed ? `${index + 1}${entry.label[0]}` : `${current ? '▸' : ' '} ${index + 1} ${entry.label}`;
    return item(label, current, current && focus === 'sections');
  });
  const state = projects.state;
  const stateLine = state
    ? paint(fitLine(collapsed ? '!' : stateLabels[state.kind], inner), {
        color: state.kind === 'loading' ? theme.muted : theme.error,
      })
    : undefined;
  // Headings, the gap and the sections always fit; projects get the rest.
  const fixed = sections.length + (collapsed ? 1 : 3) + (stateLine ? 1 : 0);
  const room = Math.max(1, height - fixed);
  const cursor = focus === 'projects' ? projectCursor : projects.items.findIndex(entry => entry.id === currentProject);
  const [start, end] = windowAround(Math.max(0, cursor), projects.items.length, room);
  const projectRows = projects.items.slice(start, end).map((entry, offset) => {
    const current = entry.id === currentProject;
    const name = safeText(entry.name);
    const label = collapsed ? name.slice(0, 2) : `${current ? '▸' : ' '} ${name}`;
    return item(label, current, focus === 'projects' && start + offset === projectCursor);
  });

  const rows = collapsed
    ? [...projectRows, ...(stateLine ? [stateLine] : []), paint('──', { color: theme.borderMuted }), ...sections]
    : [heading('Projects'), ...projectRows, ...(stateLine ? [stateLine] : []), '', heading('Sections'), ...sections];
  const lines: string[] = [];
  for (let row = 0; row < height; row++) lines.push(` ${fitLine(rows[row] ?? '', inner, true)} ${border}`);
  return lines;
}
