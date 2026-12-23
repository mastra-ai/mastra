import type {
  KnowledgeImporterRunView,
  KnowledgeImporterView,
  KnowledgeNoteView,
  KnowledgePageSummary,
  KnowledgeProvenanceView,
  MastraProject,
  PlatformKnowledgeInspection,
} from '@mastra/platform';
import { errorState } from '../components/chrome.js';
import type { ViewState } from '../components/chrome.js';
import type { Env } from '../components/screen.js';
import { fitLine, paint } from '../components/style.js';
import { TextField } from '../components/text-field.js';
import { formatDuration, formatTime, payloadText, wrapLines } from '../format.js';
import { PlatformKey } from '../platform-key.js';
import type { Theme } from '../theme.js';
import { activityPanel, runsPanel } from './browse-charts.js';
import type { Run } from './browse-charts.js';
import { BrowseScreen } from './browse.js';
import type { BrowseRow, Level, LevelKey } from './browse.js';
import { clean, orDash } from './infrastructure.js';
import { mapPanel, neighborhood } from './knowledge-charts.js';
import type { MapPage } from './knowledge-charts.js';

type KnowledgeInstance = Awaited<ReturnType<MastraProject['knowledgeInstances']['list']>>[number];

const PAGE_SIZE = 25;
/** How long the cursor rests on a page before the explorer reads its text for the preview. */
const PREVIEW_REST_MS = 150;
/** Lines of a page's text the preview shows. */
const PREVIEW_LINES = 14;

type Preview =
  | { kind: 'resting' }
  | { kind: 'reading' }
  | { kind: 'read'; body: string }
  | { kind: 'failed'; message: string };
/** Each page's preview, by page ID. */
type Previews = Map<string, Preview>;

const time = (value: string | null | undefined) => (value ? formatTime(value) : '—');

/** `agent:support · thread t-1`, the author and conversation a change came from. */
function by(provenance: KnowledgeProvenanceView | undefined): string {
  if (!provenance) return '—';
  return `${clean(provenance.author)}${provenance.sourceThreadId ? ` · thread ${clean(provenance.sourceThreadId)}` : ''}`;
}

/** Stored text as written: credentials redacted, escapes removed, length bounded, line breaks kept. */
function prose(text: string): string {
  return payloadText(text);
}

/** A page's child count for its column: `20`, `20+` when the service stopped counting, or nothing. */
const childCount = (page: KnowledgePageSummary) =>
  page.childCount ? `${page.childCount}${page.childCountCapped ? '+' : ''}` : '';

/** A scope named by its address reads as what it is: `Organization`, `Project`. */
function pageName(page: KnowledgePageSummary): string {
  const name = clean(page.name);
  if (!page.isScope || page.name !== page.address) return name;
  const kind = /^([a-z]+):/.exec(page.address ?? '')?.[1];
  return kind === 'org' ? 'Organization' : kind === 'project' ? 'Project' : name;
}

/** A tree row whose children aren't shown: its twig points right. */

const runTone = (status: string) =>
  status === 'succeeded' ? 'success' : status === 'failed' ? 'failed' : status === 'running' ? 'queued' : 'stopped';

/**
 * A project's Knowledge, read-only: instances, the page tree with bodies and notes, search with
 * provenance, page activity, and importers with their runs, changes and diffs. Nothing here writes,
 * runs an importer, or calls a model: search is the service's word search.
 */
export class Knowledge extends BrowseScreen {
  #inspections = new Map<string, PlatformKnowledgeInspection>();
  /** The instance the open levels belong to, for `/` search. */
  #instanceId?: string;

  constructor(
    env: Env,
    private readonly project: MastraProject,
    private readonly key: PlatformKey = new PlatformKey(project),
  ) {
    super(env, {
      crumb: 'Knowledge',
      noun: 'instances',
      empty: 'This project has no Knowledge instances.',
      widths: [16, 12, 6],
      header: ['id', 'status', 'region'],
      load: async () => {
        await key.ready;
        return { rows: (await project.knowledgeInstances.list()).map(instance => this.#instanceRow(instance)) };
      },
    });
    key.onChange(() => {
      this.#inspections.clear();
      this.refreshCurrent();
    });
    this.changed();
  }

  protected note(): string {
    return 'Read-only. Pages are knowledge documents; importers are their sources, and runs are ingestion. k sets the Platform API key it reads with.';
  }

  #inspect(instanceId: string): PlatformKnowledgeInspection {
    let inspection = this.#inspections.get(instanceId);
    if (!inspection) {
      inspection = this.key.project.getKnowledgeInspection({ instanceId });
      this.#inspections.set(instanceId, inspection);
    }
    return inspection;
  }

  /** A refused read inside an instance is the Knowledge service turning down the sign-in, not an expired session. */
  protected override failureState(error: unknown): ViewState {
    return this.depth() < 2 ? super.failureState(error) : this.key.failure(error, 'Knowledge reads');
  }

  protected override sectionKey(data: string): boolean {
    if (data === 'k') {
      this.editor = this.key.editor(() => (this.editor = undefined));
      return true;
    }
    if (data !== '/' || this.depth() < 2 || !this.#instanceId) return false;
    const instanceId = this.#instanceId;
    const field = new TextField({
      placeholder: 'words to find in page names, bodies and notes',
      onSubmit: text => {
        const query = text.trim();
        if (!query) return;
        this.editor = undefined;
        this.reset([this.#sections(instanceId), this.#search(instanceId, query)]);
      },
    });
    this.editor = { label: 'search', field, help: 'Word search, best matches first; no model calls' };
    return true;
  }

  #instanceRow(instance: KnowledgeInstance): BrowseRow {
    const ready = instance.status === 'ready';
    return {
      id: instance.id,
      name: clean(instance.id),
      status: clean(instance.status),
      cells: [clean(instance.id), clean(instance.status), orDash(instance.region)],
      details: [
        ['ID', clean(instance.id)],
        ['Status', clean(instance.status)],
        ...(instance.error ? ([['Error', clean(instance.error)]] as [string, string][]) : []),
        ['Region', orDash(instance.region)],
        ['Database', orDash(instance.projectDatabaseId)],
        ['Created', time(instance.createdAt)],
        ['Updated', time(instance.updatedAt)],
        ['Contents', ready ? 'Enter to read pages, search and importers' : 'Readable once the instance is ready.'],
      ],
      ...(ready && {
        openLabel: 'Enter open',
        open: () => {
          this.#instanceId = instance.id;
          return this.#sections(instance.id);
        },
      }),
    };
  }

  #sections(instanceId: string): Level {
    const section = (id: string, name: string, about: string, open: () => Level | void): BrowseRow => ({
      id,
      name,
      status: 'ready',
      cells: [name],
      details: [['', about]],
      open,
    });
    return {
      crumb: instanceId,
      noun: 'sections',
      empty: '',
      widths: [24],
      keys: [{ key: '/', label: '/ search', always: true, run: () => undefined }],
      load: async () => ({
        rows: [
          section(
            'pages',
            'Pages',
            'The page tree: scopes, then their pages. Open a page to read its body and notes.',
            () => this.#pages(instanceId),
          ),
          section(
            'search',
            'Search',
            'Find pages and notes by their words. Results show who wrote them and from which thread.',
            () => {
              this.sectionKey('/');
            },
          ),
          section(
            'importers',
            'Importers',
            'Sources that write pages: their schedule, runs, changes and diffs. Settings and credentials are not shown.',
            () => this.#importers(instanceId),
          ),
          section('activity', 'Activity', 'Recent page and note changes, newest first, with their author.', () =>
            this.#activity(instanceId),
          ),
        ],
      }),
    };
  }

  /**
   * A row of the explorer: `lead` is the tree's guides before it, `path` the pages above it,
   * and `expand` opens a closed page in place, so Enter explores before it reads.
   */
  #pageRow(
    instanceId: string,
    page: KnowledgePageSummary,
    place: { lead: string; open: boolean; path: string[]; expand: () => void; preview: Previews },
  ): BrowseRow {
    const children = childCount(page);
    const name = pageName(page);
    const twig = children ? (place.open ? '▾' : '▸') : '·';
    const closed = Boolean(children && !place.open);
    return {
      id: page.id,
      name,
      status: page.pending ? 'queued' : 'ready',
      cells: [`${place.lead}${twig} ${name}`, children],
      hero: width => this.#preview(instanceId, page, place.path, closed, place.preview, width),
      details: [
        [page.isScope ? 'Address' : 'Key', orDash(page.isScope ? page.address : page.key)],
        ['Updated', `${time(page.updatedAt)} · ${by(page.updatedBy)}`],
        ['Created', `${time(page.createdAt)} · ${by(page.createdBy)}`],
        ...(page.pending ? ([['Status', 'Being written']] as [string, string][]) : []),
      ],
      gauge: page.childCount ? { scale: 'size', segments: [{ value: page.childCount, tone: 'accent' }] } : undefined,
      openLabel: closed ? 'Enter open' : 'Enter read',
      open: () => {
        if (!closed) return this.#page(instanceId, page.id, name, page);
        place.expand();
        return undefined;
      },
    };
  }

  /**
   * The selected page as an explorer previews a file: where it sits, then the start of its text.
   * The text is read once the cursor rests on the page, so scrolling past pages reads nothing.
   */
  #preview(
    instanceId: string,
    page: KnowledgePageSummary,
    path: string[],
    closed: boolean,
    previews: Previews,
    width: number,
  ): string[] {
    const { theme } = this.env;
    const state = previews.get(page.id);
    if (!state) {
      previews.set(page.id, { kind: 'resting' });
      setTimeout(() => {
        if (this.selected()?.id !== page.id) return void previews.delete(page.id);
        previews.set(page.id, { kind: 'reading' });
        this.#inspect(instanceId)
          .page(page.id, { noteLimit: 1 })
          .then(
            view => previews.set(page.id, { kind: 'read', body: view.page.body }),
            error => previews.set(page.id, { kind: 'failed', message: errorState(error).message }),
          )
          .finally(() => this.changed());
      }, PREVIEW_REST_MS);
    }
    const name = pageName(page);
    const count = childCount(page);
    const facts = [
      page.isScope ? 'scope' : 'page',
      ...(count ? [`${count} ${page.childCount === 1 ? 'page' : 'pages'} below`] : []),
      `v${page.version}`,
    ].join(' · ');
    const lines = [
      fitLine(
        paint(`${page.isScope ? '◇' : '◆'} `, { color: theme.accent }) + paint(name, { color: theme.text, bold: true }),
        width,
      ),
      ...(path.length ? wrapLines(paint([...path, name].join(' › '), { color: theme.muted }), width) : []),
      fitLine(paint(facts, { color: theme.muted }), width),
      ...(page.description ? wrapLines(paint(clean(page.description), { color: theme.secondary }), width) : []),
      fitLine(paint('─'.repeat(width), { color: theme.borderMuted }), width),
    ];
    const muted = (text: string) => wrapLines(paint(text, { color: theme.muted }), width);
    if (!state || state.kind !== 'read') {
      if (state?.kind === 'failed')
        return [...lines, ...wrapLines(paint(state.message, { color: theme.error }), width)];
      return [...lines, ...muted('Reading…')];
    }
    const more = closed
      ? `Enter or → shows its ${count} pages; Enter again reads it.`
      : 'Enter reads the rest, with its notes.';
    // Imported pages often start with their own title, which the preview already shows.
    const [lead = '', ...rest] = state.body.trim().split('\n');
    const text = lead.replace(/^#+\s*/, '').trim() === clean(page.name) ? rest.join('\n').trim() : state.body.trim();
    if (!text) return [...lines, ...muted(count ? `No text of its own. ${more}` : 'This page has no body.')];
    const body = wrapLines(paint(prose(text), { color: theme.secondary }), width);
    if (body.length <= PREVIEW_LINES) return [...lines, ...body];
    return [...lines, ...body.slice(0, PREVIEW_LINES), ...muted(`… ${more}`)];
  }

  /**
   * The page tree as a file explorer: scopes start open, → or Enter opens a page's children
   * under it, Enter on an open page or a leaf reads it, ← on a child moves to the page it's
   * under and ← on an open page closes it. The pane beside the tree previews the selected page.
   * Each open page shows its first children; the rest are a row away, as their own level.
   */
  #pages(instanceId: string, parent?: { id: string; name: string }): Level {
    const open = new Set<string>();
    /** Pages with children, so → knows a closed one. */
    const folders = new Set<string>();
    /** Each row's parent within this level, so ← on a child moves to the page it's under. */
    const parents = new Map<string, string>();
    const previews: Previews = new Map();
    let first = true;
    let shown: MapPage[] = [];
    /** Children already read, so opening or closing a page doesn't read every open page again. */
    const read = new Map<string, ReturnType<PlatformKnowledgeInspection['tree']>>();
    let toggled = false;
    const toggle = (id: string, opened: boolean) => {
      if (opened) open.add(id);
      else open.delete(id);
      toggled = true;
      this.refreshCurrent();
    };
    const inspect = () => this.#inspect(instanceId);
    return {
      crumb: parent?.name ?? 'pages',
      noun: 'pages',
      empty: parent ? 'This page has no child pages.' : 'This instance has no scopes yet.',
      widths: [32, 5],
      header: ['page', 'pages'],
      gauge: { width: 12, label: '' },
      panel: (_rows, width, theme) => mapPanel(shown, width, theme),
      keys: [
        {
          key: 'right',
          label: '→ open',
          applies: row => folders.has(row.id) && !open.has(row.id),
          run: row => toggle(row!.id, true),
        },
        {
          key: 'left',
          label: '← close',
          applies: row => open.has(row.id),
          run: row => toggle(row!.id, false),
        },
        {
          key: 'left',
          label: '← up',
          applies: row => !open.has(row.id) && parents.has(row.id),
          run: row => this.selectRow(parents.get(row!.id)!),
        },
        { key: '/', label: '/ search', always: true, run: () => undefined },
      ],
      load: async (cursor, signal) => {
        const level = await inspect().tree({ parentId: parent?.id, cursor, limit: PAGE_SIZE, signal });
        // Scopes are only containers, so the first read opens them, as Platform does.
        if (first) for (const page of level.pages) if (page.isScope && page.childCount) open.add(page.id);
        first = false;
        // A refresh reads everything again; opening or closing a page reuses what it read.
        if (!toggled) {
          read.clear();
          previews.clear();
        }
        toggled = false;
        const children = (id: string) => {
          let tree = read.get(id);
          if (!tree) {
            // Not tied to this read's signal: a later read can share it after this one ends.
            tree = inspect().tree({ parentId: id, limit: PAGE_SIZE });
            read.set(id, tree);
            tree.catch(() => read.delete(id));
          }
          return tree;
        };
        parents.clear();
        folders.clear();
        const rows: BrowseRow[] = [];
        const mapped: MapPage[] = [];
        /**
         * `guides` is the tree's lines carried down from the pages above; `root` pages have none.
         * `source` is the top page below the scopes a page sits under, which the map sizes.
         */
        const walk = async (
          pages: KnowledgePageSummary[],
          at: { guides: string; root: boolean; more: boolean; under?: string; source?: string; path: string[] },
        ) => {
          const opened = await Promise.all(
            pages.map(page => (open.has(page.id) && page.childCount ? children(page.id) : undefined)),
          );
          for (const [index, page] of pages.entries()) {
            const below = opened[index];
            const last = index === pages.length - 1 && !at.more;
            const lead = at.root ? '' : `${at.guides}${last ? '└ ' : '├ '}`;
            const guides = at.root ? '' : `${at.guides}${last ? '  ' : '│ '}`;
            if (at.under) parents.set(page.id, at.under);
            if (page.childCount) folders.add(page.id);
            const own = page.isScope ? undefined : (at.source ?? pageName(page));
            mapped.push({
              source: own && !at.source ? own : undefined,
              weight: (page.childCount ?? 0) + 1,
              at: Date.parse(page.updatedAt),
              author: page.updatedBy ?? page.createdBy,
            });
            rows.push(
              this.#pageRow(instanceId, page, {
                lead,
                open: Boolean(below),
                path: at.path,
                expand: () => toggle(page.id, true),
                preview: previews,
              }),
            );
            if (!below) continue;
            await walk(below.pages, {
              guides,
              root: false,
              more: Boolean(below.nextCursor),
              under: page.id,
              source: own,
              path: [...at.path, pageName(page)],
            });
            if (!below.nextCursor) continue;
            parents.set(`more:${page.id}`, page.id);
            rows.push(this.#moreRow(instanceId, page, below.pages.length, `${guides}└ `));
          }
        };
        await walk(level.pages, { guides: '', root: true, more: false, path: parent ? [parent.name] : [] });
        shown = mapped;
        return {
          rows,
          next: level.nextCursor,
          note: level.truncated
            ? 'The service stopped walking scopes at its limit, so some scopes may be missing.'
            : undefined,
        };
      },
    };
  }

  /** The rest of an open page's children, past the first ones listed under it. */
  #moreRow(instanceId: string, page: KnowledgePageSummary, shown: number, lead: string): BrowseRow {
    const total = page.childCount ?? shown;
    const rest = total - shown;
    const name = pageName(page);
    return {
      id: `more:${page.id}`,
      name: `${name} more`,
      status: 'idle',
      cells: [`${lead}… ${rest > 0 ? `${rest}${page.childCountCapped ? '+' : ''} more` : 'more'}`, ''],
      details: [
        ['Shown', `The first ${shown} of ${name}’s ${childCount(page)} pages`],
        ['Enter', `Lists every page under ${name}, a page at a time`],
      ],
      openLabel: 'Enter list all',
      open: () => this.#pages(instanceId, { id: page.id, name }),
    };
  }

  /** `known` is the page as the tree listed it, whose child count a page read doesn't carry. */
  #page(instanceId: string, pageId: string, name: string, known?: KnowledgePageSummary): Level {
    return {
      crumb: name,
      noun: 'notes',
      empty: '',
      load: async (cursor, signal) => {
        const view = await this.#inspect(instanceId).page(pageId, { noteCursor: cursor, noteLimit: 20, signal });
        return {
          next: view.notesNextCursor,
          lines: width => {
            const { theme } = this.env;
            const page = view.page;
            const field = (label: string, value: string) =>
              wrapLines(value, Math.max(1, width - 13)).map((part, index) =>
                fitLine(
                  paint(index ? ' '.repeat(13) : label.padEnd(13), { color: theme.muted }) +
                    paint(part, { color: theme.text }),
                  width,
                ),
              );
            const path = [...view.ancestors.map(pageName), clean(page.name)].join(' › ');
            const placed = {
              ...view,
              page: {
                ...page,
                childCount: page.childCount ?? known?.childCount,
                childCountCapped: page.childCountCapped ?? known?.childCountCapped,
              },
              ancestors: view.ancestors.map(item => ({ ...item, name: pageName(item) })),
            };
            const body = page.body ? prose(page.body) : '';
            return [
              fitLine(paint(clean(page.name), { color: theme.accent, bold: true }), width),
              ...field('Path', path),
              ...field('ID', clean(page.id)),
              ...field(page.isScope ? 'Address' : 'Key', orDash(page.isScope ? page.address : page.key)),
              ...field('Version', String(page.version)),
              ...field('Created', `${time(page.createdAt)} · ${by(page.createdBy)}`),
              ...field('Updated', `${time(page.updatedAt)} · ${by(page.updatedBy)}`),
              ...(page.description ? field('Description', clean(page.description)) : []),
              '',
              heading(theme, width, 'Neighborhood'),
              ...neighborhood(placed, width, theme),
              '',
              heading(theme, width, `Body · ${page.body.length} characters`),
              ...(body
                ? wrapLines(paint(body, { color: theme.secondary }), width)
                : [paint('This page has no body.', { color: theme.muted })]),
              '',
              heading(theme, width, `Notes · ${view.notes.length} shown${view.notesNextCursor ? ', more with n' : ''}`),
              ...(view.notes.length
                ? view.notes.flatMap(note => noteLines(theme, width, note))
                : [paint('No notes on this page.', { color: theme.muted })]),
              '',
              heading(theme, width, 'Linked'),
              ...field('Related', view.related.length ? view.related.map(item => clean(item.name)).join(', ') : 'none'),
              ...field(
                'Mentioned by',
                view.mentionedBy.length ? `${view.mentionedBy.length} notes on other pages` : 'none',
              ),
            ];
          },
        };
      },
    };
  }

  #search(instanceId: string, query: string): Level {
    return {
      crumb: `search “${query}”`,
      noun: 'results',
      empty: 'No pages or notes match those words.',
      widths: [22, 5, 19],
      header: ['page', 'kind', 'noted'],
      keys: [{ key: '/', label: '/ search again', always: true, run: () => undefined }],
      load: async (_cursor, signal) => {
        const hits = await this.#inspect(instanceId).search(query, { limit: PAGE_SIZE, signal });
        return {
          note: `Word search, best matches first; up to ${PAGE_SIZE} results.`,
          rows: hits.map((hit, index): BrowseRow => {
            const page = hit.page;
            const name = clean(page.name);
            const match = hit.type === 'note' ? hit.note.text : (page.description ?? page.body);
            const provenance = hit.type === 'note' ? hit.note.provenance : page.updatedBy;
            const at = hit.type === 'note' ? hit.note.updatedAt : page.updatedAt;
            return {
              id: `${index}:${hit.type === 'note' ? hit.note.id : page.id}`,
              name,
              status: 'ready',
              cells: [name, hit.type, time(at)],
              details: [
                ['Match', hit.type === 'note' ? 'A note on this page' : 'The page itself'],
                ['Page', name],
                ['Page ID', clean(page.id)],
                [page.isScope ? 'Address' : 'Key', orDash(page.isScope ? page.address : page.key)],
                ['Written by', by(provenance)],
                ['When', time(at)],
              ],
              more: width => [
                heading(this.env.theme, width, hit.type === 'note' ? 'Note' : 'Page text'),
                ...wrapLines(paint(prose(match.slice(0, 600)), { color: this.env.theme.secondary }), width),
              ],
              openLabel: 'Enter read page',
              open: () => this.#page(instanceId, page.id, name),
            };
          }),
        };
      },
    };
  }

  #activity(instanceId: string): Level {
    return {
      crumb: 'Activity',
      noun: 'events',
      empty: 'No page activity yet.',
      widths: [14, 18, 19],
      header: ['action', 'author', 'at'],
      panel: (rows, width, theme) =>
        activityPanel(
          'activity',
          'events',
          rows.flatMap(row => (row.at ? [{ at: Date.parse(row.at), group: row.cells[0] ?? '' }] : [])),
          width,
          theme,
          action =>
            /deleted|removed/.test(action)
              ? theme.error
              : /created|added/.test(action)
                ? theme.success
                : /note/.test(action)
                  ? theme.highlight
                  : theme.accent,
          'what',
        ),
      load: async (cursor, signal) => {
        const { events, nextCursor } = await this.#inspect(instanceId).activity({ cursor, limit: PAGE_SIZE, signal });
        return {
          next: nextCursor,
          rows: events.map(event => ({
            id: event.id,
            name: clean(event.pageId),
            status: event.action.endsWith('deleted') || event.action.endsWith('removed') ? 'stopped' : 'ready',
            at: event.createdAt,
            cells: [clean(event.action), clean(event.provenance.author), time(event.createdAt)],
            details: [
              ['Action', clean(event.action)],
              ['Page ID', clean(event.pageId)],
              ...(event.noteId ? ([['Note ID', clean(event.noteId)]] as [string, string][]) : []),
              ['Scope ID', clean(event.scopeId)],
              ['By', by(event.provenance)],
              ['At', time(event.createdAt)],
            ],
            openLabel: 'Enter read page',
            open: () => this.#page(instanceId, event.pageId, clean(event.pageId)),
          })),
        };
      },
    };
  }

  #importers(instanceId: string): Level {
    const imported: LevelKey = {
      key: 'i',
      label: 'i imported pages',
      run: row => this.#importedPages(instanceId, row!.id, row!.name),
    };
    return {
      crumb: 'Importers',
      noun: 'importers',
      empty: 'This instance has no importers.',
      widths: [16, 8, 10],
      header: ['importer', 'pages', 'last run'],
      keys: [imported],
      load: async (_cursor, signal) => ({
        rows: (await this.#inspect(instanceId).listImporters({ signal })).map(importer =>
          this.#importerRow(instanceId, importer),
        ),
      }),
    };
  }

  #importerRow(instanceId: string, importer: KnowledgeImporterView): BrowseRow {
    const name = clean(importer.label);
    const latest = importer.latestRun;
    const schedule = importer.schedule;
    return {
      id: importer.id,
      name,
      status: importer.paused ? 'paused' : latest ? runTone(latest.status) : 'stopped',
      cells: [
        name,
        importer.source === 'builtin' ? 'built-in' : 'custom',
        importer.paused ? 'paused' : latest ? clean(latest.status) : 'never run',
      ],
      details: [
        ['Importer', name],
        ['ID', clean(importer.id)],
        ['Source', importer.source === 'builtin' ? 'Built-in' : 'Custom, from a deploy'],
        ['Writes to', clean(importer.scope)],
        ...(importer.pathPrefix ? ([['Path prefix', clean(importer.pathPrefix)]] as [string, string][]) : []),
        ...(importer.connectionId ? ([['Connection', clean(importer.connectionId)]] as [string, string][]) : []),
        ...(importer.environmentId
          ? ([
              ['Environment', `${orDash(importer.environmentName)} (${clean(importer.environmentId)})`],
              ['Live deploy', importer.inLiveDeploy ? 'yes' : 'no, not in the running deploy'],
            ] as [string, string][])
          : []),
        ['Paused', importer.paused ? 'yes' : 'no'],
        [
          'Schedule',
          schedule
            ? `${clean(schedule.cron)}${schedule.enabled ? '' : ' (disabled)'} · next ${time(schedule.nextRunAt)}`
            : 'none, runs on demand',
        ],
        ['Latest run', latest ? `${clean(latest.status)} · ${time(latest.startedAt)}` : 'never run'],
        ...(latest?.error ? ([['Error', clean(latest.error)]] as [string, string][]) : []),
        ['Settings', 'not shown; settings and credentials can hold secrets'],
      ],
      openLabel: 'Enter runs',
      open: () => this.#runs(instanceId, importer.id, name),
    };
  }

  #importedPages(instanceId: string, importerId: string, name: string): Level {
    return {
      crumb: `${name} pages`,
      noun: 'pages',
      empty: 'This importer has not written any pages.',
      widths: [18, 22],
      header: ['page', 'path'],
      load: async (cursor, signal) => {
        const { items, nextCursor } = await this.#inspect(instanceId).importedPages(importerId, {
          cursor,
          limit: PAGE_SIZE,
          signal,
        });
        return {
          next: nextCursor,
          rows: items.map(page => ({
            id: page.address,
            name: clean(page.name),
            status: page.pageId ? 'ready' : 'stopped',
            cells: [clean(page.name), clean(page.path)],
            details: [
              ['Name', clean(page.name)],
              ['Address', clean(page.address)],
              ['Path', clean(page.path)],
              ['Page ID', orDash(page.pageId)],
              ['Imported', time(page.importedAt)],
            ],
            ...(page.pageId && {
              openLabel: 'Enter read page',
              open: () => this.#page(instanceId, page.pageId!, clean(page.name)),
            }),
          })),
        };
      },
    };
  }

  #runs(instanceId: string, importerId: string, name: string): Level {
    // What the runs chart needs of each loaded run, by run ID.
    const runs = new Map<string, Run>();
    return {
      crumb: name,
      noun: 'runs',
      empty: 'This importer has not run yet.',
      widths: [8, 10, 8, 19],
      header: ['run', 'status', 'trigger', 'started'],
      panel: (rows, width, theme) =>
        runsPanel(
          rows.flatMap(row => runs.get(row.id) ?? []),
          width,
          theme,
        ),
      load: async (cursor, signal) => {
        const { items, nextCursor } = await this.#inspect(instanceId).listRuns(importerId, {
          cursor,
          limit: 20,
          signal,
        });
        for (const run of items) runs.set(run.id, chartRun(run));
        return {
          next: nextCursor,
          poll: items.some(run => run.status === 'running'),
          rows: items.map(run => runRow(run, () => this.#changes(instanceId, importerId, run.id))),
        };
      },
    };
  }

  #changes(instanceId: string, importerId: string, runId: string): Level {
    const limit = PAGE_SIZE;
    return {
      crumb: runId,
      noun: 'changes',
      empty: 'This run changed no pages.',
      widths: [8, 18, 19],
      header: ['change', 'page', 'at'],
      load: async (cursor, signal) => {
        const result = await this.#inspect(instanceId).runChanges(importerId, runId, { after: cursor, limit, signal });
        const running = result.run.status === 'running';
        return {
          next: !result.done && result.changes.length === limit ? result.nextCursor : null,
          poll: running,
          note: running ? 'This run is still importing; its changes refresh every few seconds.' : undefined,
          rows: result.changes.map(change => ({
            id: change.address,
            name: clean(change.name),
            status: change.change === 'removed' ? 'stopped' : 'ready',
            cells: [clean(change.change), clean(change.name), time(change.changedAt)],
            details: [
              ['Change', clean(change.change)],
              ['Name', clean(change.name)],
              ['Address', clean(change.address)],
              ['Path', clean(change.path)],
              ['Page ID', orDash(change.pageId)],
              ['Changed', time(change.changedAt)],
              ['Diff', change.hasDiff ? 'kept' : 'not kept'],
            ],
            ...(change.hasDiff && {
              openLabel: 'Enter diff',
              open: () => this.#diff(instanceId, importerId, runId, change.address, clean(change.name)),
            }),
          })),
        };
      },
    };
  }

  #diff(instanceId: string, importerId: string, runId: string, address: string, name: string): Level {
    return {
      crumb: `${name} diff`,
      noun: 'diff',
      empty: '',
      load: async (_cursor, signal) => {
        const diff = await this.#inspect(instanceId).runDiff(importerId, runId, address, { signal });
        return {
          lines: width => {
            const { theme } = this.env;
            if (diff === null) return [paint('The run kept no body diff for this page.', { color: theme.muted })];
            return prose(diff)
              .split('\n')
              .flatMap(line =>
                wrapLines(
                  paint(line, {
                    color: line.startsWith('+') ? theme.success : line.startsWith('-') ? theme.error : theme.secondary,
                  }),
                  width,
                ),
              );
          },
        };
      },
    };
  }
}

function heading(theme: Theme, width: number, text: string): string {
  return fitLine(paint(text, { color: theme.accent, bold: true }), width);
}

function noteLines(theme: Theme, width: number, note: KnowledgeNoteView): string[] {
  return [
    ...wrapLines(paint(`• ${prose(note.text)}`, { color: theme.text }), width),
    fitLine(
      paint(
        `  ${by(note.provenance)} · ${time(note.updatedAt)}${note.when ? ` · true as of ${clean(note.when)}` : ''} · visible in ${note.stampScopeIds.length} scope${note.stampScopeIds.length === 1 ? '' : 's'}`,
        { color: theme.muted },
      ),
      width,
    ),
  ];
}

function runRow(run: KnowledgeImporterRunView, open: () => Level): BrowseRow {
  const elapsed = run.completedAt ? new Date(run.completedAt).getTime() - new Date(run.startedAt).getTime() : undefined;
  return {
    id: run.id,
    name: clean(run.id),
    status: runTone(run.status),
    cells: [clean(run.id), clean(run.status), clean(run.trigger), time(run.startedAt)],
    details: [
      ['Run', clean(run.id)],
      ['Status', clean(run.status)],
      ...(run.error
        ? ([['Error', `${clean(run.error)}${run.errorCode ? ` (${clean(run.errorCode)})` : ''}`]] as [string, string][])
        : []),
      ['Trigger', clean(run.trigger)],
      ['Pages', `${run.pagesCreated} created · ${run.pagesUpdated} updated · ${run.pagesRemoved} removed`],
      ['Started', time(run.startedAt)],
      ['Completed', run.completedAt ? time(run.completedAt) : 'still running'],
      ['Duration', elapsed !== undefined && Number.isFinite(elapsed) ? formatDuration(elapsed) : '—'],
    ],
    openLabel: 'Enter changes',
    open,
  };
}

function chartRun(run: KnowledgeImporterRunView): Run {
  const started = new Date(run.startedAt).getTime();
  const completed = run.completedAt ? new Date(run.completedAt).getTime() : undefined;
  return {
    status: run.status,
    at: started,
    created: run.pagesCreated,
    updated: run.pagesUpdated,
    removed: run.pagesRemoved,
    durationMs: completed !== undefined && Number.isFinite(completed - started) ? completed - started : undefined,
  };
}
