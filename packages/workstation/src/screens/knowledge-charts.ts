import type { KnowledgePageDetail, KnowledgeProvenanceView } from '@mastra/platform';
import { buckets, colorFor, sparkline, stackedBar } from '../components/charts.js';
import { fitLine, paint } from '../components/style.js';
import { formatAgo } from '../format.js';
import type { Theme } from '../theme.js';
import { legend, section, tally } from './observability-charts.js';

/** A page as the map counts it: the source it sits under, its size, and when and by whom it was written. */
export interface MapPage {
  /** The top page it sits under below the scopes, e.g. `notion`; a source is its own. */
  source?: string;
  /** Pages it holds, itself included. */
  weight: number;
  at: number;
  author?: KnowledgeProvenanceView;
}

/** Who wrote something, as a kind: importers, agents, people, or the host itself. */
export function authorKind(provenance: KnowledgeProvenanceView | undefined): string {
  const kind = /^([a-z]+):/.exec(provenance?.author ?? '')?.[1];
  return kind === 'importer' ? 'imported' : kind === 'agent' ? 'agents' : kind === 'user' ? 'people' : 'host';
}

/** Imported pages in the accent, agents' in the highlight, people's in blue, the host's muted. */
function kindColor(kind: string, theme: Theme): string {
  return kind === 'imported'
    ? theme.accent
    : kind === 'agents'
      ? theme.highlight
      : kind === 'people'
        ? (theme.palette[2] ?? theme.secondary)
        : theme.muted;
}

function legendBy(groups: Map<string, number>, color: (name: string) => string, theme: Theme, room: number) {
  let used = 0;
  const parts: string[] = [];
  for (const [name, count] of groups) {
    const text = ` ${name} ${count}`;
    if (used + text.length + 2 > room) break;
    used += text.length + 2;
    parts.push(paint('●', { color: color(name) }) + paint(text, { color: theme.secondary }));
  }
  return parts.join('  ');
}

/**
 * The shown tree at a glance: how big each source is, when its pages were written, and who
 * wrote them. Says nothing for fewer than two pages or a narrow pane.
 */
export function mapPanel(pages: MapPage[], width: number, theme: Theme): string[] {
  const barWidth = Math.max(10, Math.min(40, Math.floor(width * 0.32)));
  const room = width - barWidth - 12;
  if (pages.length < 2 || room < 20) return [];
  const label = (text: string) => paint(` ${text.padEnd(8)}`, { color: theme.muted });
  const lines = [section('map', width, theme, `${pages.length} pages shown`)];

  const sources = new Map<string, number>();
  for (const page of pages) if (page.source) sources.set(page.source, (sources.get(page.source) ?? 0) + page.weight);
  const sized = new Map([...sources].sort((a, b) => b[1] - a[1]));
  if (sized.size) {
    const bar = stackedBar(
      [...sized].map(([name, value]) => ({ value, color: colorFor(name, theme.palette) })),
      barWidth,
    );
    lines.push(`${label('sources')}${bar}  ${legend(sized, theme, room)}`);
  }

  const times = pages.map(page => page.at).filter(Number.isFinite);
  const newest = Math.max(...times);
  const oldest = Math.min(...times);
  const ago = (at: number) => formatAgo(new Date(at).toISOString());
  if (newest - oldest < 60_000) {
    // An import writes its pages in one burst; a chart of one instant would be one bar.
    const burst = paint('▁'.repeat(barWidth - 1) + '█', { color: theme.accent });
    lines.push(
      `${label('written')}${burst}  ${paint(`all within a minute, ${ago(newest)}`, { color: theme.secondary })}`,
    );
  } else {
    const range = buckets(pages, page => page.at, barWidth);
    const spark = range ? sparkline(range.slices.map(slice => slice.length)) : '';
    lines.push(
      `${label('written')}${paint(spark, { color: theme.accent })}  ${paint(`newest ${ago(newest)} · oldest ${ago(oldest)}`, { color: theme.secondary })}`,
    );
  }

  const kinds = tally(pages, page => authorKind(page.author));
  const byKind = stackedBar(
    [...kinds].map(([name, value]) => ({ value, color: kindColor(name, theme) })),
    barWidth,
  );
  lines.push(`${label('by')}${byKind}  ${legendBy(kinds, name => kindColor(name, theme), theme, room)}`);
  return lines.map(line => fitLine(line, width));
}

const safe = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');

/**
 * Where a page sits and what it touches, drawn as a small graph: its ancestors down to it,
 * then a branch each for its child pages, the pages its notes relate to, the notes elsewhere
 * that cite it, and its own notes by who wrote them.
 */
export function neighborhood(view: KnowledgePageDetail, width: number, theme: Theme): string[] {
  const line = (text: string) => paint(text, { color: theme.borderMuted });
  const name = (text: string) => paint(safe(text), { color: theme.secondary });
  const lines: string[] = [];

  // Each level hangs its `└─` under its parent's glyph, three columns in.
  const prefix = (level: number) => (level ? ` ${'   '.repeat(level - 1)}${line('└─ ')}` : ' ');
  const shown = view.ancestors.slice(-3);
  if (view.ancestors.length > shown.length) lines.push(` ${paint('⋮', { color: theme.muted })}`);
  shown.forEach((ancestor, index) =>
    lines.push(`${prefix(index)}${paint('◇', { color: theme.muted })} ${name(ancestor.name)}`),
  );
  const depth = shown.length;
  lines.push(`${prefix(depth)}${paint(`◆ ${safe(view.page.name)}`, { color: theme.accent, bold: true })}`);
  const pad = ` ${'   '.repeat(depth)}`;

  const branches: [string, string][] = [];
  const children = view.page.childCount;
  if (children)
    branches.push([
      'holds',
      paint(`▤ ${children}${view.page.childCountCapped ? '+' : ''} child page${children === 1 ? '' : 's'}`, {
        color: theme.text,
      }),
    ]);
  if (view.related.length) {
    const room = Math.max(10, width - pad.length - 20);
    let used = 0;
    const named: string[] = [];
    for (const page of view.related) {
      const text = safe(page.name);
      if (named.length && used + text.length + 4 > room) break;
      used += text.length + 4;
      named.push(paint('●', { color: colorFor(page.id, theme.palette) }) + ' ' + name(page.name));
    }
    const rest = view.related.length - named.length;
    branches.push(['related', named.join('  ') + (rest ? paint(`  +${rest}`, { color: theme.muted }) : '')]);
  }
  if (view.mentionedBy.length) {
    const pages = new Set(view.mentionedBy.map(note => note.pageId)).size;
    branches.push([
      'cited by',
      paint(
        `❝ ${view.mentionedBy.length} note${view.mentionedBy.length === 1 ? '' : 's'} on ${pages} other page${pages === 1 ? '' : 's'}`,
        { color: theme.text },
      ),
    ]);
  }
  if (view.notes.length) {
    const kinds = tally(view.notes, note => authorKind(note.provenance));
    const bar = stackedBar(
      [...kinds].map(([kind, value]) => ({ value, color: kindColor(kind, theme) })),
      Math.min(12, view.notes.length * 2),
    );
    const who = [...kinds].map(([kind, count]) => `${count} ${kind === 'imported' ? 'imported' : `by ${kind}`}`);
    branches.push([
      'notes',
      `${bar} ${paint(`${view.notes.length}${view.notesNextCursor ? '+' : ''} · ${who.join(' · ')}`, { color: theme.text })}`,
    ]);
  }

  if (!branches.length) {
    lines.push(`${pad}${line('└── ')}${paint('nothing links here yet', { color: theme.muted })}`);
  } else {
    branches.forEach(([label, value], index) => {
      const last = index === branches.length - 1;
      const stem = line(`${last ? '└' : '├'}── ${label} ${'─'.repeat(Math.max(1, 9 - label.length))} `);
      lines.push(`${pad}${stem}${value}`);
    });
  }
  // Three or more kinds of link: the page is part of the web, not a leaf.
  if (branches.length >= 3) lines.push(`${pad}    ${paint('✦ well connected', { color: theme.success })}`);
  return lines.map(text => fitLine(text, width));
}
