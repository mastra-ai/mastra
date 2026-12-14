import type {
  KnowledgeImporterRunView,
  KnowledgeImporterView,
  KnowledgeNoteView,
  KnowledgePageSummary,
  KnowledgeProvenanceView,
  MastraProject,
  PlatformKnowledgeInspection,
} from '@mastra/platform';
import type { Env } from '../components/screen.js';
import { fitLine, paint } from '../components/style.js';
import { TextField } from '../components/text-field.js';
import { formatDuration, formatTime, payloadText, wrapLines } from '../format.js';
import type { Theme } from '../theme.js';
import { BrowseScreen } from './browse.js';
import type { BrowseRow, Level, LevelKey } from './browse.js';
import { clean, orDash } from './infrastructure.js';

type KnowledgeInstance = Awaited<ReturnType<MastraProject['knowledgeInstances']['list']>>[number];

const PAGE_SIZE = 25;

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
  ) {
    super(env, {
      crumb: 'Knowledge',
      noun: 'instances',
      empty: 'This project has no Knowledge instances.',
      widths: [16, 12, 6],
      header: ['id', 'status', 'region'],
      load: async () => ({
        rows: (await project.knowledgeInstances.list()).map(instance => this.#instanceRow(instance)),
      }),
    });
    this.changed();
  }

  protected note(): string {
    return 'Read-only. Pages are knowledge documents; importers are their sources, and runs are ingestion.';
  }

  #inspect(instanceId: string): PlatformKnowledgeInspection {
    let inspection = this.#inspections.get(instanceId);
    if (!inspection) {
      inspection = this.project.getKnowledgeInspection({ instanceId });
      this.#inspections.set(instanceId, inspection);
    }
    return inspection;
  }

  protected override sectionKey(data: string): boolean {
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

  #pageRow(instanceId: string, page: KnowledgePageSummary): BrowseRow {
    const children = page.childCount ? `${page.childCount}${page.childCountCapped ? '+' : ''}` : '';
    const name = clean(page.name);
    return {
      id: page.id,
      name,
      status: page.pending ? 'queued' : 'ready',
      cells: [name, page.isScope ? 'scope' : orDash(page.key), children ? `${children} ▸` : ''],
      details: [
        ['Name', name],
        ['ID', clean(page.id)],
        [page.isScope ? 'Address' : 'Key', orDash(page.isScope ? page.address : page.key)],
        ['Description', orDash(page.description)],
        ['Version', String(page.version)],
        ['Children', children || 'none'],
        ['Created', `${time(page.createdAt)} · ${by(page.createdBy)}`],
        ['Updated', `${time(page.updatedAt)} · ${by(page.updatedBy)}`],
        ...(page.pending ? ([['Status', 'Being written']] as [string, string][]) : []),
      ],
      openLabel: 'Enter read',
      open: () => this.#page(instanceId, page.id, name),
    };
  }

  #pages(instanceId: string, parent?: { id: string; name: string }): Level {
    return {
      crumb: parent?.name ?? 'pages',
      noun: 'pages',
      empty: parent ? 'This page has no child pages.' : 'This instance has no scopes yet.',
      widths: [22, 12, 5],
      header: ['page', 'key', ''],
      keys: [
        {
          key: 'right',
          label: '→ child pages',
          applies: row => /▸$/.test(row.cells[2] ?? ''),
          run: row => this.#pages(instanceId, { id: row!.id, name: row!.name }),
        },
        { key: '/', label: '/ search', always: true, run: () => undefined },
      ],
      load: async (cursor, signal) => {
        const level = await this.#inspect(instanceId).tree({ parentId: parent?.id, cursor, limit: PAGE_SIZE, signal });
        return {
          rows: level.pages.map(page => this.#pageRow(instanceId, page)),
          next: level.nextCursor,
          note: level.truncated
            ? 'The service stopped walking scopes at its limit, so some scopes may be missing.'
            : undefined,
        };
      },
    };
  }

  #page(instanceId: string, pageId: string, name: string): Level {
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
            const path = [...view.ancestors.map(item => clean(item.name)), clean(page.name)].join(' › ');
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
      load: async (cursor, signal) => {
        const { events, nextCursor } = await this.#inspect(instanceId).activity({ cursor, limit: PAGE_SIZE, signal });
        return {
          next: nextCursor,
          rows: events.map(event => ({
            id: event.id,
            name: clean(event.pageId),
            status: event.action.endsWith('deleted') || event.action.endsWith('removed') ? 'stopped' : 'ready',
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
    return {
      crumb: name,
      noun: 'runs',
      empty: 'This importer has not run yet.',
      widths: [8, 10, 8, 19],
      header: ['run', 'status', 'trigger', 'started'],
      load: async (cursor, signal) => {
        const { items, nextCursor } = await this.#inspect(instanceId).listRuns(importerId, {
          cursor,
          limit: 20,
          signal,
        });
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
