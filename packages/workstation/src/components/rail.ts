import { safeText } from '../conversation.js';
import type { DomainId, InfrastructureCategory, RailEntry } from '../navigation.js';
import { railEntries } from '../navigation.js';
import type { Theme } from '../theme.js';
import type { ViewState } from './chrome.js';
import { stateLabels } from './chrome.js';
import { fitLine, paint } from './style.js';

const EXPANDED_WIDTH = 22;

export function railWidth(columns: number): number {
  return columns < 100 ? 5 : EXPANDED_WIDTH;
}

export interface ProjectList {
  items: { id: string; name: string }[];
  /** A failed or loading list, shown instead of pretending the projects are gone. */
  state?: ViewState;
}

export interface RailOptions {
  projects: ProjectList;
  /** The organization the rail sits in; clicking the row opens the switcher. */
  organization?: string;
  currentProject: string;
  /** Index into `projects.items` highlighted while the projects part has focus. */
  projectCursor: number;
  domain: DomainId;
  /** Highlights the entry matching this infrastructure category when the domain is infrastructure. */
  category?: InfrastructureCategory;
  /** Index into `railEntries` highlighted while the sections part has focus. */
  sectionCursor: number;
  /** Which part of the rail has keyboard focus, if any. */
  focus?: 'projects' | 'sections';
  collapsed: boolean;
  height: number;
}

/** What sits on one rail row, so clicks can land on it. */
export type RailTarget =
  | { kind: 'project'; index: number }
  | { kind: 'section'; index: number }
  | { kind: 'organization' }
  | { kind: 'new-project' };

/** The entry the rail highlights as current: the open section, by category for Infrastructure. */
export function currentEntryIndex(domain: DomainId, category?: InfrastructureCategory): number {
  const exact = railEntries.findIndex(
    entry => entry.domain === domain && (entry.domain !== 'infrastructure' || entry.category === category),
  );
  return exact >= 0 ? exact : railEntries.findIndex(entry => entry.domain === domain);
}

/** Window of `count` rows out of `total`, keeping `index` in view. */
function windowAround(index: number, total: number, count: number): [number, number] {
  if (total <= count) return [0, total];
  const start = Math.max(0, Math.min(index - Math.floor(count / 2), total - count));
  return [start, start + count];
}

/** Two-letter form of an entry for the collapsed rail. */
function initials(entry: RailEntry): string {
  const words = entry.label.split(' ');
  return words.length > 1 ? `${words[0]![0]}${words[1]![0]}` : entry.label.slice(0, 2);
}

/**
 * Persistent navigation: the user's projects, then the current project's sections, grouped and
 * named like the Platform sidebar. Collapses to initials on narrow terminals. Returns the rendered
 * lines and, per line, what a click on it should do.
 */
export function rail(theme: Theme, options: RailOptions): { lines: string[]; targets: (RailTarget | undefined)[] } {
  const {
    projects,
    organization,
    currentProject,
    projectCursor,
    domain,
    category,
    sectionCursor,
    focus,
    collapsed,
    height,
  } = options;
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

  const current = currentEntryIndex(domain, category);
  const rows: { text: string; target?: RailTarget }[] = [];
  const sections: typeof rows = [];
  railEntries.forEach((entry, index) => {
    if (!collapsed && entry.group) sections.push({ text: '' }, { text: heading(entry.group) });
    const isCurrent = index === current;
    const label = collapsed ? initials(entry) : `${isCurrent ? '▸' : ' '} ${entry.label}`;
    sections.push({
      text: item(label, isCurrent, focus === 'sections' && index === sectionCursor),
      target: { kind: 'section', index },
    });
  });

  const state = projects.state;
  const stateLine = state
    ? paint(fitLine(collapsed ? '!' : stateLabels[state.kind], inner), {
        color: state.kind === 'loading' ? theme.muted : theme.error,
      })
    : undefined;
  // The organization, headings, the gap, "+ New project" and the sections always fit; projects get the rest.
  const fixed = sections.length + (collapsed ? 3 : 5) + (stateLine ? 1 : 0);
  const room = Math.max(1, height - fixed);
  const cursor = focus === 'projects' ? projectCursor : projects.items.findIndex(entry => entry.id === currentProject);
  const [start, end] = windowAround(Math.max(0, cursor), projects.items.length, room);
  projects.items.slice(start, end).forEach((entry, offset) => {
    const isCurrent = entry.id === currentProject;
    const name = safeText(entry.name);
    const label = collapsed ? name.slice(0, 2) : `${isCurrent ? '▸' : ' '} ${name}`;
    rows.push({
      text: item(label, isCurrent, focus === 'projects' && start + offset === projectCursor),
      target: { kind: 'project', index: start + offset },
    });
  });
  if (stateLine) rows.push({ text: stateLine });
  // Projects are created right here; the row opens a dialog, it never creates by itself.
  rows.push({
    text: paint(fitLine(collapsed ? '+' : '+ New project', inner), { color: theme.muted }),
    target: { kind: 'new-project' },
  });
  if (collapsed) rows.push({ text: paint('──', { color: theme.borderMuted }) });
  else {
    rows.unshift({ text: heading('Projects') });
    rows.push({ text: '' });
  }
  // The organization sits above everything: clicking it switches the whole workspace.
  rows.unshift(
    {
      text: paint(fitLine(collapsed ? '⌂' : `⌂ ${safeText(organization ?? 'Organization')}`, inner), {
        color: theme.secondary,
        bold: true,
      }),
      target: { kind: 'organization' },
    },
    ...(collapsed ? [] : [{ text: '' }]),
  );
  rows.push(...sections);

  const lines: string[] = [];
  const targets: (RailTarget | undefined)[] = [];
  for (let row = 0; row < height; row++) {
    const entry = rows[row];
    lines.push(` ${fitLine(entry?.text ?? '', inner, true)} ${border}`);
    targets.push(entry?.target);
  }
  return { lines, targets };
}
