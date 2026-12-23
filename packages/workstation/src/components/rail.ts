import { safeText } from '../conversation.js';
import type { DomainId, InfrastructureCategory, ObservabilityView, RailEntry } from '../navigation.js';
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
  /** The project list's state: a failed or loading list is flagged under the current project. */
  projects: ProjectList;
  /** The organization the rail sits in; clicking the row opens the switcher. */
  organization?: string;
  /** The open project's name; clicking it opens project search. */
  currentProjectName: string;
  domain: DomainId;
  /** Highlights the entry matching this infrastructure category when the domain is infrastructure. */
  category?: InfrastructureCategory;
  /** Highlights the entry matching this view when the domain is Traces. */
  view?: ObservabilityView;
  /** Index into `railEntries` highlighted while the sections part has focus. */
  sectionCursor: number;
  /** Whether the sections have keyboard focus. */
  focus?: 'sections';
  collapsed: boolean;
  height: number;
}

/** What sits on one rail row, so clicks can land on it. */
export type RailTarget = { kind: 'project' } | { kind: 'section'; index: number } | { kind: 'organization' };

/** The entry the rail highlights as current: the open section, by category for Infrastructure and view for Traces. */
export function currentEntryIndex(
  domain: DomainId,
  category?: InfrastructureCategory,
  view?: ObservabilityView,
): number {
  const exact = railEntries.findIndex(
    entry =>
      entry.domain === domain &&
      (entry.domain !== 'infrastructure' || entry.category === category) &&
      (entry.domain !== 'traces' || entry.view === view),
  );
  return exact >= 0 ? exact : railEntries.findIndex(entry => entry.domain === domain);
}

/** Two-letter form of an entry for the collapsed rail. */
function initials(entry: RailEntry): string {
  const words = entry.label.split(' ');
  return words.length > 1 ? `${words[0]![0]}${words[1]![0]}` : entry.label.slice(0, 2);
}

/**
 * Persistent navigation: the organization, the open project, then its sections, grouped and
 * named like the Platform sidebar. Collapses to initials on narrow terminals. Returns the rendered
 * lines and, per line, what a click on it should do.
 */
export function rail(theme: Theme, options: RailOptions): { lines: string[]; targets: (RailTarget | undefined)[] } {
  const {
    projects,
    organization,
    currentProjectName,
    domain,
    category,
    view,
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

  const current = currentEntryIndex(domain, category, view);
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
  // Other projects are found by search; the rail names the open one, and clicking it opens that search.
  const name = safeText(currentProjectName);
  rows.push({
    text: item(collapsed ? name.slice(0, 2) : `▸ ${name}`, true, false),
    target: { kind: 'project' },
  });
  if (state && state.kind !== 'loading')
    rows.push({ text: paint(fitLine(collapsed ? '!' : stateLabels[state.kind], inner), { color: theme.error }) });
  if (collapsed) rows.push({ text: paint('──', { color: theme.borderMuted }) });
  else {
    rows.unshift({ text: heading('Project') });
    rows.push(
      { text: paint(fitLine('Ctrl+P search', inner), { color: theme.muted }), target: { kind: 'project' } },
      { text: '' },
    );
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
