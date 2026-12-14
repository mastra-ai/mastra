import type {
  FilePreview,
  FilesystemDirectoryPage,
  MastraProject,
  PlatformBrowserRecording,
  PlatformBrowserSession,
  PlatformDatabase,
  PlatformDeploy,
  PlatformEnvironment,
  PlatformFilesystemInspector,
  PlatformFilesystemRecord,
  PlatformKnowledgeInstance,
  PlatformMemoryInstance,
  PlatformSandboxRecord,
} from '@mastra/platform';
import { errorState, stateView } from '../components/chrome.js';
import type { ViewState } from '../components/chrome.js';
import { isKey } from '../components/keys.js';
import { Screen } from '../components/screen.js';
import type { Env } from '../components/screen.js';
import { block, columns, fitLine, paint } from '../components/style.js';
import { redactText, safeText } from '../conversation.js';
import { fit, formatAgo, formatTime, formatWhen, maxPayloadCharacters, wrapLines } from '../format.js';
import type { WorkspaceScope } from '../navigation.js';
import type { Theme } from '../theme.js';

export type CategoryId =
  | 'environments'
  | 'deploys'
  | 'databases'
  | 'filesystems'
  | 'sandboxes'
  | 'browsers'
  | 'memory'
  | 'knowledge';

const categories: {
  id: CategoryId;
  label: string;
  noun: string;
  environment: boolean;
  columns: number[];
  header: string[];
}[] = [
  // prettier-ignore
  { id: 'environments', label: 'Environments', noun: 'environments', environment: false, columns: [16, 11, 7], header: ['name', 'type', 'region'] },
  // prettier-ignore
  { id: 'deploys', label: 'Deploys', noun: 'deploys', environment: true, columns: [10, 8, 16, 12], header: ['status', 'id', 'branch', 'created'] },
  // prettier-ignore
  { id: 'databases', label: 'Databases', noun: 'databases', environment: false, columns: [12, 7, 13, 14], header: ['name', 'kind', 'status', 'environment'] },
  // prettier-ignore
  { id: 'filesystems', label: 'Files', noun: 'file systems', environment: true, columns: [14, 13], header: ['name', 'status'] },
  // prettier-ignore
  { id: 'sandboxes', label: 'Sandboxes', noun: 'sandboxes', environment: true, columns: [12, 13, 12], header: ['id', 'status', 'created'] },
  // prettier-ignore
  { id: 'browsers', label: 'Browsers', noun: 'browser sessions', environment: true, columns: [10, 9, 12], header: ['id', 'status', 'started'] },
  // prettier-ignore
  { id: 'memory', label: 'Memory', noun: 'memory instances', environment: false, columns: [14, 13, 12], header: ['name', 'status', 'environment'] },
  // prettier-ignore
  { id: 'knowledge', label: 'Knowledge', noun: 'knowledge instances', environment: false, columns: [12, 13, 6], header: ['id', 'status', 'region'] },
];

/** Statuses that change on their own; while one is on screen the panel re-reads itself. */
const transitional = new Set(['provisioning', 'queued', 'uploading', 'starting', 'building', 'deploying']);

type Action = 'logs' | 'files' | 'recordings';

/** One row, already reduced to terminal-safe text, so rendering never sees raw records. */
export interface Item {
  id: string;
  status: string;
  cells: string[];
  details: [string, string][];
  action?: Action;
  environmentId?: string;
}

interface Listing {
  key: string;
  items: Item[];
  page: number;
  hasMore: boolean;
  total?: number;
  /** Set while there is nothing to show yet, or when a read failed with nothing kept. */
  state?: ViewState;
  /** A refresh that failed while older rows stay on screen, marked stale. */
  staleReason?: string;
  loadedAt?: string;
  /** Page and reload count the rows were read for; equal means there's nothing to fetch. */
  token?: string;
}

interface FilesState {
  filesystemId: string;
  name: string;
  inspector?: PlatformFilesystemInspector;
  openState?: ViewState;
  path: string;
  /** The continuation token of each page read so far; index 0 is the first page. */
  cursors: (string | undefined)[];
  page?: FilesystemDirectoryPage;
  listState?: ViewState;
  cursor: number;
  previewPath?: string;
  preview?: FilePreview;
  previewState?: ViewState;
}

interface Attached {
  /** The row it belongs to. */
  itemId: string;
  title: string;
  lines?: string[];
  state?: ViewState;
}

export const clean = (value: unknown): string =>
  safeText(redactText(String(value)))
    .replace(/\s+/g, ' ')
    .trim();
export const orDash = (value: unknown) => (value === null || value === undefined || value === '' ? '—' : clean(value));

function bytes(size: number | null | undefined): string {
  if (size === null || size === undefined) return '—';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / 1024 / 1024).toFixed(1)} MiB`;
}

function statusColor(status: string, theme: Theme): string {
  if (['ready', 'running', 'success'].includes(status)) return theme.success;
  if (['failed', 'crashed', 'error'].includes(status)) return theme.error;
  if (transitional.has(status) || status === 'recording' || status === 'paused') return theme.warning;
  return theme.muted;
}

/** Long diagnostic text keeps its end, where the latest output and the failure usually are. */
function diagnosticLines(text: string): string[] {
  const safe = safeText(redactText(text));
  const kept =
    safe.length > maxPayloadCharacters
      ? `… ${safe.length - maxPayloadCharacters} earlier characters not shown\n${safe.slice(-maxPayloadCharacters)}`
      : safe;
  return kept.replace(/\n$/, '').split('\n');
}

/**
 * The project's hosted resources, one category at a time: what exists, its status and its recorded
 * failures. Read-only: nothing here provisions, deletes, restarts, runs commands or requests credentials.
 */
export class Infrastructure extends Screen {
  /** How often a panel showing a provisioning or deploying resource re-reads itself. */
  static pollInterval = 5000;

  #visible = false;
  #scope: WorkspaceScope;
  #environments: PlatformEnvironment[] = [];
  #category: CategoryId = 'environments';
  #listings = new Map<string, Listing>();
  #pages = new Map<string, number>();
  #reloads = new Map<string, number>();
  #selected = new Map<string, string>();
  #fallback = new Map<string, number>();
  #attached?: Attached;
  #attachRequest = 0;
  #files?: FilesState;
  #detailScroll = 0;
  #height = 1;
  /** Where the last render put the visible list rows, so clicks can land on them. */
  #listLayout?: { top: number; start: number; count: number; listWidth: number };
  /** Whether the last render showed the compact `‹ Label i/n ›` tab line instead of every label. */
  #tabsCompact = false;

  constructor(
    env: Env,
    private readonly project: MastraProject,
    scope: WorkspaceScope,
  ) {
    super(env);
    this.#scope = scope;
    this.changed();
  }

  /** Reads and polling happen only while this section is on screen. */
  set visible(visible: boolean) {
    this.#visible = visible;
    this.changed();
  }

  set scope(scope: WorkspaceScope) {
    if (scope.environmentId !== this.#scope.environmentId) this.#closeAttached();
    this.#scope = scope;
    this.changed();
  }

  /** The category on screen, so the rail can highlight the matching sidebar entry. */
  get category(): CategoryId {
    return this.#category;
  }

  /** Opens a category directly, as the sidebar entries and clicks on the tab line do. */
  show(category: CategoryId) {
    if (category === this.#category) return;
    this.#category = category;
    this.#closeAttached();
    this.#detailScroll = 0;
    this.changed();
  }

  /** The workspace's environment list, used to name the environment a resource belongs to. */
  set environments(environments: PlatformEnvironment[]) {
    this.#environments = environments;
    this.env.invalidate();
  }

  protected override onRefresh(): void {
    if (!this.#visible) return;
    if (this.#files) this.#files = { ...this.#files, page: undefined, previewPath: this.#files.previewPath };
    this.#reload();
  }

  #definition(id = this.#category) {
    return categories.find(item => item.id === id)!;
  }

  /** Listing key: environment categories are separate per environment. */
  #key(id = this.#category): string | undefined {
    const environment = this.#definition(id).environment;
    if (!environment) return id;
    return this.#scope.environmentId ? `${id}:${this.#scope.environmentId}` : undefined;
  }

  #reload() {
    const key = this.#key();
    if (key) this.#reloads.set(key, (this.#reloads.get(key) ?? 0) + 1);
    if (this.#attached) this.#attachRequest++;
    this.changed();
  }

  #closeAttached() {
    this.#attached = undefined;
    this.#files = undefined;
    this.#detailScroll = 0;
  }

  #items(): Item[] {
    const key = this.#key();
    return (key && this.#listings.get(key)?.items) || [];
  }

  #cursor(): number {
    const key = this.#key();
    const items = this.#items();
    if (!key || !items.length) return 0;
    const id = this.#selected.get(key);
    const index = id ? items.findIndex(item => item.id === id) : -1;
    if (index >= 0) return index;
    return Math.min(this.#fallback.get(key) ?? 0, items.length - 1);
  }

  #select(index: number) {
    const key = this.#key();
    const items = this.#items();
    if (!key || !items.length) return;
    const next = Math.max(0, Math.min(items.length - 1, index));
    this.#selected.set(key, items[next]!.id);
    this.#fallback.set(key, next);
    this.#detailScroll = 0;
  }

  #environmentName(id: string | null | undefined): string {
    if (!id) return 'project';
    return clean(this.#environments.find(environment => environment.id === id)?.name ?? id);
  }

  async #fetch(
    id: CategoryId,
    environmentId: string | undefined,
    page: number,
    signal: AbortSignal,
  ): Promise<{ items: Item[]; hasMore: boolean; total?: number }> {
    const project = this.project;
    const all = (items: Item[]) => ({ items, hasMore: false, total: items.length });
    switch (id) {
      case 'environments':
        return all((await project.environments.list({ signal })).map(environmentItem));
      case 'deploys':
        return all((await project.environments.listDeploys(environmentId!)).map(deployItem));
      case 'databases':
        return all(
          (await project.databases.list()).map(item => databaseItem(item, this.#environmentName(item.environmentId))),
        );
      case 'filesystems':
        return all((await project.filesystems.list(environmentId!)).map(filesystemItem));
      case 'sandboxes': {
        const result = await project.sandboxes.listPage(environmentId!, { page: page + 1, signal });
        return { items: result.sandboxes.map(sandboxItem), hasMore: result.hasMore, total: result.total };
      }
      case 'browsers': {
        const result = await project.browsers.listPage(environmentId!, { page: page + 1, signal });
        return { items: result.browserSessions.map(browserItem), hasMore: result.hasMore };
      }
      case 'memory':
        return all(
          (await project.memoryInstances.list()).map(item =>
            memoryItem(item, this.#environmentName(item.environmentId)),
          ),
        );
      case 'knowledge':
        return all((await project.knowledgeInstances.list()).map(knowledgeItem));
    }
  }

  protected override effects(): void {
    const key = this.#key();
    const page = key ? (this.#pages.get(key) ?? 0) : 0;
    const token = `${page}:${key ? (this.#reloads.get(key) ?? 0) : 0}`;
    this.effect('list', [this.#visible, key, token], () => {
      if (!this.#visible || !key) return;
      const existing = this.#listings.get(key);
      if (existing?.token === token) return;
      const category = this.#category;
      const environmentId = this.#scope.environmentId;
      const controller = new AbortController();
      const kept = existing?.page === page ? existing.items : [];
      this.#listings.set(key, {
        key,
        items: kept,
        page,
        hasMore: existing?.hasMore ?? false,
        total: existing?.total,
        loadedAt: existing?.loadedAt,
        state: kept.length ? undefined : { kind: 'loading', message: `Loading ${this.#definition(category).noun}…` },
      });
      this.#fetch(category, environmentId, page, controller.signal)
        .then(result => {
          if (controller.signal.aborted) return;
          this.#listings.set(key, {
            key,
            ...result,
            page,
            token,
            loadedAt: new Date().toISOString(),
            state: result.items.length
              ? undefined
              : {
                  kind: 'empty',
                  message:
                    page > 0
                      ? 'This page is empty.'
                      : `No ${this.#definition(category).noun}${this.#definition(category).environment ? ' in this environment' : ' in this project'}.`,
                },
          });
          this.changed();
        })
        .catch(error => {
          if (controller.signal.aborted) return;
          const failure = errorState(error);
          const previous = this.#listings.get(key);
          this.#listings.set(key, {
            key,
            items: kept,
            page,
            hasMore: previous?.hasMore ?? false,
            total: previous?.total,
            loadedAt: previous?.loadedAt,
            token,
            ...(kept.length ? { staleReason: failure.message } : { state: failure }),
          });
          this.changed();
        });
      return () => controller.abort();
    });

    const moving = this.#visible && this.#items().some(item => transitional.has(item.status));
    this.effect('poll', [moving, key], () => {
      if (!moving) return;
      const timer = setInterval(() => this.#reload(), Infrastructure.pollInterval);
      return () => clearInterval(timer);
    });

    const attached = this.#attached;
    this.effect('attached', [attached?.itemId, attached?.title, this.#attachRequest], () => {
      if (!attached) return;
      const item = this.#items().find(row => row.id === attached.itemId);
      const environmentId = item?.environmentId ?? this.#scope.environmentId;
      if (!item || !environmentId) return;
      const controller = new AbortController();
      const done = (update: Partial<Attached>) => {
        if (controller.signal.aborted || this.#attached?.itemId !== attached.itemId) return;
        this.#attached = { ...this.#attached, ...update };
        this.changed();
      };
      this.#attached = { ...attached, state: { kind: 'loading', message: `Loading ${attached.title.toLowerCase()}…` } };
      const request =
        item.action === 'logs'
          ? this.project.environments
              .deployLogs(environmentId, item.id)
              .then(text =>
                text.trim()
                  ? { lines: diagnosticLines(text) }
                  : { state: { kind: 'empty', message: 'This deploy wrote no logs.' } as ViewState },
              )
          : this.project.browsers
              .recordings(item.id)
              .then(recordings =>
                recordings.length
                  ? { lines: recordings.map(recordingLine) }
                  : { state: { kind: 'empty', message: 'This session has no recordings.' } as ViewState },
              );
      request
        .then(result => done({ state: undefined, lines: undefined, ...result }))
        .catch(error => done({ state: errorState(error), lines: undefined }));
      return () => controller.abort();
    });

    const files = this.#files;
    this.effect('files-open', [files?.filesystemId, this.refreshes], () => {
      if (!files) return;
      let cancelled = false;
      this.project
        .inspectFilesystem(files.filesystemId)
        .then(inspector => {
          if (cancelled || this.#files?.filesystemId !== files.filesystemId) return;
          this.#files = { ...this.#files, inspector, openState: undefined };
          this.changed();
        })
        .catch(error => {
          if (cancelled || this.#files?.filesystemId !== files.filesystemId) return;
          this.#files = { ...this.#files, openState: errorState(error) };
          this.changed();
        });
      return () => {
        cancelled = true;
      };
    });
    const pageCursor = files?.cursors.at(-1);
    this.effect(
      'files-list',
      [files?.inspector, files?.path, files?.cursors.length, pageCursor, files?.page === undefined],
      () => {
        if (!files?.inspector || files.page) return;
        const controller = new AbortController();
        const path = files.path;
        this.#files = { ...this.#files!, listState: { kind: 'loading', message: `Listing ${path}…` } };
        files.inspector
          .listDirectory({ path, cursor: pageCursor, limit: 50, signal: controller.signal })
          .then(page => {
            if (controller.signal.aborted || this.#files?.path !== path) return;
            this.#files = {
              ...this.#files,
              page,
              cursor: 0,
              listState: page.entries.length ? undefined : { kind: 'empty', message: `${path} is empty.` },
            };
            this.changed();
          })
          .catch(error => {
            if (controller.signal.aborted || this.#files?.path !== path) return;
            this.#files = { ...this.#files, listState: errorState(error) };
            this.changed();
          });
        return () => controller.abort();
      },
    );
    this.effect('files-preview', [files?.inspector, files?.previewPath], () => {
      const path = files?.previewPath;
      if (!files?.inspector || !path) return;
      const controller = new AbortController();
      this.#files = {
        ...this.#files!,
        preview: undefined,
        previewState: { kind: 'loading', message: `Reading ${path}…` },
      };
      files.inspector
        .readPreview({ path, signal: controller.signal })
        .then(preview => {
          if (controller.signal.aborted || this.#files?.previewPath !== path) return;
          this.#files = { ...this.#files, preview, previewState: undefined };
          this.changed();
        })
        .catch(error => {
          if (controller.signal.aborted || this.#files?.previewPath !== path) return;
          this.#files = { ...this.#files, previewState: errorState(error) };
          this.changed();
        });
      return () => controller.abort();
    });
  }

  handleKey(data: string): boolean {
    if (this.#files) return this.#filesKey(data);
    const items = this.#items();
    const cursor = this.#cursor();
    const key = this.#key();
    const listing = key ? this.#listings.get(key) : undefined;
    if (isKey(data, 'escape')) {
      if (!this.#attached) return false;
      this.#attached = undefined;
      this.#detailScroll = 0;
    } else if (isKey(data, 'left') || isKey(data, 'right')) {
      const index = categories.findIndex(item => item.id === this.#category);
      const next = Math.max(0, Math.min(categories.length - 1, index + (isKey(data, 'left') ? -1 : 1)));
      if (next !== index) {
        this.#category = categories[next]!.id;
        this.#closeAttached();
      }
    } else if (isKey(data, 'up')) this.#select(cursor - 1);
    else if (isKey(data, 'down')) this.#select(cursor + 1);
    else if (isKey(data, 'pageUp')) this.#detailScroll = Math.max(0, this.#detailScroll - this.#pageSize());
    else if (isKey(data, 'pageDown')) this.#detailScroll += this.#pageSize();
    else if (isKey(data, 'enter')) {
      const item = items[cursor];
      if (!item?.action) return true;
      this.#detailScroll = 0;
      if (item.action === 'files') {
        this.#files = { filesystemId: item.id, name: item.cells[0]!, path: '/', cursors: [undefined], cursor: 0 };
      } else {
        this.#attached = { itemId: item.id, title: item.action === 'logs' ? 'Deploy logs' : 'Recordings' };
        this.#attachRequest++;
      }
    } else if (data === 'n' && key && listing?.hasMore && !listing.state) {
      this.#pages.set(key, listing.page + 1);
      this.#closeAttached();
    } else if (data === 'p' && key && listing && listing.page > 0) {
      this.#pages.set(key, listing.page - 1);
      this.#closeAttached();
    } else if (data === 'r') this.#reload();
    else return isKey(data, 'tab') || /^[0-9]$/.test(data) ? false : /^[\x20-\x7e]$/.test(data);
    this.changed();
    return true;
  }

  #filesKey(data: string): boolean {
    const files = this.#files!;
    const entries = files.page?.entries ?? [];
    const parent = () => {
      if (files.path === '/') return false;
      const path = files.path.replace(/[^/]+\/$/, '');
      this.#files = {
        ...files,
        path,
        cursors: [undefined],
        page: undefined,
        cursor: 0,
        previewPath: undefined,
        preview: undefined,
        previewState: undefined,
      };
      return true;
    };
    if (isKey(data, 'escape')) {
      this.#files = undefined;
      this.#detailScroll = 0;
    } else if (isKey(data, 'up')) this.#files = { ...files, cursor: Math.max(0, files.cursor - 1) };
    else if (isKey(data, 'down')) this.#files = { ...files, cursor: Math.min(entries.length - 1, files.cursor + 1) };
    else if (isKey(data, 'left') || isKey(data, 'backspace')) parent();
    else if (isKey(data, 'pageUp')) this.#detailScroll = Math.max(0, this.#detailScroll - this.#pageSize());
    else if (isKey(data, 'pageDown')) this.#detailScroll += this.#pageSize();
    else if (isKey(data, 'enter') || isKey(data, 'right')) {
      const entry = entries[files.cursor];
      if (!entry) return true;
      this.#detailScroll = 0;
      this.#files =
        entry.type === 'directory'
          ? {
              ...files,
              path: entry.path,
              cursors: [undefined],
              page: undefined,
              cursor: 0,
              previewPath: undefined,
              preview: undefined,
              previewState: undefined,
            }
          : { ...files, previewPath: entry.path };
    } else if (data === 'n' && files.page?.hasMore && files.page.nextCursor) {
      this.#files = { ...files, cursors: [...files.cursors, files.page.nextCursor], page: undefined };
    } else if (data === 'p' && files.cursors.length > 1) {
      this.#files = { ...files, cursors: files.cursors.slice(0, -1), page: undefined };
    } else if (data === 'r') this.#files = { ...files, page: undefined, previewPath: files.previewPath };
    else return isKey(data, 'tab') || /^[0-9]$/.test(data) ? false : /^[\x20-\x7e]$/.test(data);
    this.changed();
    return true;
  }

  #pageSize() {
    return Math.max(1, this.#height - 6);
  }

  /** A click on the tab line opens that category; on a row it selects, and again it opens, like Enter. */
  click(row: number, col: number): boolean {
    const layout = this.#listLayout;
    if (!layout) return false;
    if (row === 0) {
      if (this.#tabsCompact) {
        // The compact tab line is `‹ Label i/n ›`: its left edge goes back, the rest goes forward.
        const index = categories.findIndex(item => item.id === this.#category);
        const step = col < 2 ? -1 : 1;
        this.show(categories[(index + step + categories.length) % categories.length]!.id);
        this.changed();
        return true;
      }
      let position = 0;
      for (const category of categories) {
        position += category.label.length + 2;
        if (col < position) {
          this.show(category.id);
          this.changed();
          return true;
        }
      }
      return false;
    }
    if (col >= layout.listWidth) return false;
    if (row < layout.top || row >= layout.top + layout.count) return false;
    const index = layout.start + (row - layout.top);
    if (!this.#items()[index]) return false;
    if (index === this.#cursor()) this.handleKey('\r');
    else {
      this.#select(index);
      this.changed();
    }
    return true;
  }

  /** The wheel moves the selection over the list and scrolls over the detail pane. */
  wheel(direction: 1 | -1, _row: number, col: number): boolean {
    if (this.#files) return false;
    if (this.#listLayout && col < this.#listLayout.listWidth) this.#select(this.#cursor() + direction);
    else this.#detailScroll = Math.max(0, this.#detailScroll + direction * 3);
    this.changed();
    return true;
  }

  render(width: number, height: number, _focused: boolean): string[] {
    const { theme } = this.env;
    this.#height = height;
    this.#listLayout = undefined;
    if (this.#files) return block(this.#renderFiles(width, height), height);
    const definition = this.#definition();
    const key = this.#key();
    const listing = key ? this.#listings.get(key) : undefined;
    const items = listing?.items ?? [];
    const cursor = this.#cursor();
    const environment = this.#scope.environmentName ?? this.#scope.environmentId;

    const tabs = tabLine(theme, width, this.#category, this.#listings, this.#scope.environmentId);
    this.#tabsCompact = categories.map(item => item.label).join('  ').length + 2 > width;
    const scopeText = definition.environment
      ? environment
        ? `environment ${clean(environment)}`
        : 'needs an environment'
      : 'project-wide';
    const pages =
      listing && (listing.page > 0 || listing.hasMore)
        ? ` · page ${listing.page + 1}${listing.hasMore ? ', more' : ''}`
        : '';
    const count =
      listing?.total != null
        ? ` · ${listing.total} ${definition.noun}`
        : items.length
          ? ` · ${items.length} ${definition.noun}`
          : '';
    const updated = listing?.loadedAt ? ` · updated ${formatAgo(listing.loadedAt)}` : '';
    const loading = listing && !listing.token && items.length ? ' · refreshing…' : '';
    const status = fitLine(paint(`${scopeText}${count}${pages}${updated}${loading}`, { color: theme.muted }), width);
    const stale = listing?.staleReason
      ? wrapLines(`● Stale: refresh failed — ${listing.staleReason}`, width - 1)
          .slice(0, 2)
          .map(line => fitLine(paint(line, { color: theme.error }), width))
      : [];

    const bodyHeight = Math.max(1, height - 4 - stale.length);
    let body: string[];
    if (!key) {
      body = stateView(theme, width, {
        kind: 'scope',
        message: `${definition.label} belong to an environment. Press Ctrl+K and choose one; nothing has been loaded.`,
      });
    } else if (listing?.state && !items.length) {
      body = stateView(theme, width, listing.state);
    } else {
      const listWidth = Math.max(28, Math.min(56, Math.floor(width * 0.45)));
      const detailWidth = Math.max(1, width - listWidth - 3);
      const hasHeader = Boolean(definition.header);
      const start = listWindowStart(cursor, items.length, bodyHeight, hasHeader);
      this.#listLayout = {
        top: 3 + stale.length + (hasHeader ? 1 : 0),
        start,
        count: Math.max(0, Math.min(Math.max(1, bodyHeight - (hasHeader ? 1 : 0)), items.length - start)),
        listWidth,
      };
      const list = itemList(theme, items, cursor, definition.columns, listWidth, bodyHeight, definition.header);
      const detail = this.#detail(items[cursor], detailWidth, bodyHeight);
      body = columns(
        [
          { lines: list, width: listWidth },
          { lines: Array.from({ length: bodyHeight }, () => paint(' │ ', { color: theme.borderMuted })), width: 3 },
          { lines: detail, width: detailWidth },
        ],
        bodyHeight,
      );
    }
    const hints = [
      '←→ category',
      '↑↓ select',
      items[cursor]?.action === 'logs' ? 'Enter logs' : '',
      items[cursor]?.action === 'files' ? 'Enter browse files' : '',
      items[cursor]?.action === 'recordings' ? 'Enter recordings' : '',
      listing?.hasMore ? 'n next page' : '',
      listing && listing.page > 0 ? 'p previous page' : '',
      'PgUp/PgDn scroll',
      'r refresh',
      this.#attached ? 'Esc close' : 'Esc navigation',
    ]
      .filter(Boolean)
      .join(' · ');
    return block(
      [tabs, status, ...stale, '', ...block(body, bodyHeight), fitLine(paint(hints, { color: theme.muted }), width)],
      height,
    );
  }

  #detail(item: Item | undefined, width: number, height: number): string[] {
    const { theme } = this.env;
    if (!item) return [];
    const lines: string[] = [];
    const labelWidth = Math.min(16, Math.max(...item.details.map(([label]) => label.length)) + 1);
    for (const [label, value] of item.details) {
      const wrapped = wrapLines(value, Math.max(1, width - labelWidth));
      wrapped.forEach((part, index) => {
        lines.push(
          fitLine(
            paint(index === 0 ? label.padEnd(labelWidth) : ' '.repeat(labelWidth), { color: theme.muted }) +
              paint(part, { color: label === 'Error' ? theme.error : theme.text }),
            width,
          ),
        );
      });
    }
    const attached = this.#attached?.itemId === item.id ? this.#attached : undefined;
    if (attached) {
      lines.push('', fitLine(paint(attached.title, { color: theme.accent, bold: true }), width));
      if (attached.state) lines.push(...stateView(theme, width, attached.state).slice(1));
      for (const line of attached.lines ?? []) lines.push(...wrapLines(paint(line, { color: theme.secondary }), width));
    }
    const max = Math.max(0, lines.length - height);
    const scroll = Math.min(this.#detailScroll, max);
    return lines.slice(scroll, scroll + height).map(line => fitLine(line, width));
  }

  #renderFiles(width: number, height: number): string[] {
    const { theme } = this.env;
    const files = this.#files!;
    const entries = files.page?.entries ?? [];
    const pageNumber = files.cursors.length;
    const status = fitLine(
      paint(
        `files · ${files.name} · ${files.path}${files.page ? ` · page ${pageNumber}${files.page.hasMore ? ' · more' : ''} · ${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}` : ''}`,
        { color: theme.muted },
      ),
      width,
    );
    const bodyHeight = Math.max(1, height - 4);
    let body: string[];
    if (files.openState) body = stateView(theme, width, files.openState);
    else if (!files.inspector) body = stateView(theme, width, { kind: 'loading', message: `Opening ${files.name}…` });
    else {
      const listWidth = Math.max(28, Math.min(48, Math.floor(width * 0.4)));
      const detailWidth = Math.max(1, width - listWidth - 3);
      const list =
        files.listState && !entries.length
          ? stateView(theme, listWidth, files.listState)
          : fileList(theme, entries, files.cursor, listWidth, bodyHeight);
      body = columns(
        [
          { lines: list, width: listWidth },
          { lines: Array.from({ length: bodyHeight }, () => paint(' │ ', { color: theme.borderMuted })), width: 3 },
          { lines: this.#previewLines(detailWidth, bodyHeight), width: detailWidth },
        ],
        bodyHeight,
      );
    }
    const hints = [
      '↑↓ select',
      'Enter open',
      files.path !== '/' ? '← parent' : '',
      files.page?.hasMore ? 'n next page' : '',
      pageNumber > 1 ? 'p previous page' : '',
      'PgUp/PgDn scroll',
      'r refresh',
      'Esc close files',
    ]
      .filter(Boolean)
      .join(' · ');
    return [status, '', ...block(body, bodyHeight), '', fitLine(paint(hints, { color: theme.muted }), width)];
  }

  #previewLines(width: number, height: number): string[] {
    const { theme } = this.env;
    const files = this.#files!;
    if (!files.previewPath) return [paint('Enter on a file previews its start.', { color: theme.muted })];
    if (files.previewState) return stateView(theme, width, files.previewState).slice(1);
    const preview = files.preview;
    if (!preview) return [];
    const header = fitLine(paint(clean(preview.path), { color: theme.accent, bold: true }), width);
    if (preview.kind === 'empty') return [header, paint('○ Empty file', { color: theme.muted })];
    if (preview.kind === 'binary')
      return [
        header,
        paint(`● Binary file (${orDash(preview.contentType)}, ${bytes(preview.size)}) — not shown`, {
          color: theme.warning,
        }),
      ];
    const note = preview.truncated
      ? paint(`● First ${bytes(preview.bytesRead)} of ${bytes(preview.size)}; the rest was not downloaded`, {
          color: theme.warning,
        })
      : paint(`${bytes(preview.bytesRead)}`, { color: theme.muted });
    const text = safeText(redactText(preview.text ?? ''))
      .replace(/\n$/, '')
      .split('\n');
    const lines = text.flatMap(line => wrapLines(paint(line, { color: theme.secondary }), width));
    const notes = wrapLines(note, width);
    const room = Math.max(1, height - 1 - notes.length);
    const scroll = Math.min(this.#detailScroll, Math.max(0, lines.length - room));
    return [header, ...notes, ...lines.slice(scroll, scroll + room)];
  }
}

function tabLine(
  theme: Theme,
  width: number,
  current: CategoryId,
  listings: Map<string, Listing>,
  environmentId: string | undefined,
): string {
  const failed = (id: CategoryId) => {
    const definition = categories.find(item => item.id === id)!;
    const key = definition.environment ? (environmentId ? `${id}:${environmentId}` : undefined) : id;
    const state = key ? listings.get(key)?.state : undefined;
    return state?.kind === 'error' || state?.kind === 'denied' || state?.kind === 'signed-out';
  };
  const full = categories.map(item => item.label).join('  ');
  if (full.length + 2 > width) {
    const index = categories.findIndex(item => item.id === current);
    return fitLine(
      paint(`‹ ${categories[index]!.label} ${index + 1}/${categories.length} ›`, { color: theme.accent, bold: true }),
      width,
    );
  }
  return fitLine(
    categories
      .map(item =>
        item.id === current
          ? paint(` ${item.label} `, { color: theme.accent, background: theme.selectedBackground, bold: true })
          : paint(` ${item.label} `, { color: failed(item.id) ? theme.error : theme.secondary }),
      )
      .join(''),
    width,
  );
}

/** First row shown by `itemList`, keeping the cursor centered: clicks use it to find the clicked row. */
export function listWindowStart(cursor: number, count: number, height: number, header: boolean): number {
  const listHeight = Math.max(1, height - (header ? 1 : 0));
  return Math.max(0, Math.min(cursor - Math.floor(listHeight / 2), count - listHeight));
}

export function itemList(
  theme: Theme,
  items: Item[],
  cursor: number,
  widths: number[],
  width: number,
  height: number,
  header?: string[],
): string[] {
  const head = header
    ? [
        fitLine(
          paint(`   ${header.map((cell, i) => fit(cell, widths[i] ?? 10)).join(' ')}`, { color: theme.muted }),
          width,
        ),
      ]
    : [];
  const listHeight = Math.max(1, height - head.length);
  const start = listWindowStart(cursor, items.length, height, Boolean(header));
  const rows = items.slice(start, start + listHeight).map((item, index) => {
    const isCursor = start + index === cursor;
    const background = isCursor ? theme.selectedBackground : undefined;
    const [first = '', ...rest] = item.cells;
    const firstWidth = widths[0] ?? 12;
    return fitLine(
      paint(isCursor ? '▸' : ' ', { color: theme.accent, background }) +
        paint('● ', { color: statusColor(item.status, theme), background }) +
        paint(fit(first, firstWidth), { color: isCursor ? theme.accent : theme.text, bold: isCursor, background }) +
        paint(rest.map((cell, i) => ` ${fit(cell, widths[i + 1] ?? 10)}`).join(''), {
          color: theme.secondary,
          background,
        }),
      width,
    );
  });
  return [...head, ...rows];
}

function fileList(
  theme: Theme,
  entries: FilesystemDirectoryPage['entries'],
  cursor: number,
  width: number,
  height: number,
): string[] {
  const start = Math.max(0, Math.min(cursor - Math.floor(height / 2), entries.length - height));
  return entries.slice(start, start + height).map((entry, index) => {
    const isCursor = start + index === cursor;
    const background = isCursor ? theme.selectedBackground : undefined;
    const name = clean(entry.type === 'directory' ? `${entry.name}/` : entry.name);
    const size = entry.type === 'file' ? bytes(entry.size) : '';
    return fitLine(
      paint(isCursor ? '▸ ' : '  ', { color: theme.accent, background }) +
        paint(fit(name, Math.max(1, width - 13)), {
          color: entry.type === 'directory' ? theme.highlight : isCursor ? theme.accent : theme.text,
          bold: isCursor,
          background,
        }) +
        paint(` ${size.padStart(10)}`, { color: theme.muted, background }),
      width,
    );
  });
}

function recordingLine(recording: PlatformBrowserRecording): string {
  return `${clean(recording.recordingId)} · ${clean(recording.format)} · ${clean(recording.status)} · ${formatTime(recording.startedAt)} → ${recording.endedAt ? formatTime(recording.endedAt) : 'still recording'}`;
}

function environmentItem(environment: PlatformEnvironment): Item {
  const names = environment.envVars ? Object.keys(environment.envVars).sort() : undefined;
  return {
    id: environment.id,
    status: 'ready',
    cells: [clean(environment.name), clean(environment.type), orDash(environment.region)],
    details: [
      ['ID', clean(environment.id)],
      ['Type', clean(environment.type)],
      ['Region', orDash(environment.region)],
      ['Branch', orDash(environment.branch)],
      ['Server URL', orDash(environment.customServerUrl ?? environment.instanceUrl)],
      [
        'Variables',
        names === undefined ? 'not returned' : names.length ? `${names.map(clean).join(', ')} (values hidden)` : 'none',
      ],
      ['Created', formatWhen(typeof environment.createdAt === 'string' ? environment.createdAt : null)],
    ],
  };
}

function deployItem(deploy: PlatformDeploy): Item {
  const commit = deploy.githubCommitSha ? clean(deploy.githubCommitSha).slice(0, 7) : '';
  return {
    id: deploy.id,
    status: deploy.status,
    environmentId: deploy.environmentId,
    action: 'logs',
    cells: [
      clean(deploy.status),
      clean(deploy.id),
      [orDash(deploy.githubBranch), commit].filter(Boolean).join('@'),
      formatAgo(deploy.createdAt),
    ],
    details: [
      ['ID', clean(deploy.id)],
      ['Status', clean(deploy.status)],
      ['Branch', orDash(deploy.githubBranch)],
      ['Commit', orDash(deploy.githubCommitSha)],
      ['Mastra', orDash(deploy.mastraVersion)],
      ['URL', orDash(deploy.instanceUrl)],
      ['Created', formatWhen(deploy.createdAt)],
      ...(deploy.error ? [['Error', clean(deploy.error)] as [string, string]] : []),
    ],
  };
}

function databaseItem(database: PlatformDatabase, environment: string): Item {
  return {
    id: database.id,
    status: database.status,
    environmentId: database.environmentId ?? undefined,
    cells: [clean(database.name), clean(database.kind), clean(database.status), environment],
    details: [
      ['ID', clean(database.id)],
      ['Kind', clean(database.kind)],
      ['Status', clean(database.status)],
      ['Scope', database.environmentId ? `environment ${environment}` : 'project'],
      ['Region', orDash(database.region)],
      ['Created', formatWhen(database.createdAt)],
      ['Updated', formatWhen(database.updatedAt)],
      ...(database.error ? [['Error', clean(database.error)] as [string, string]] : []),
      ['Connection', 'Not requested here; credentials are never shown.'],
    ],
  };
}

function filesystemItem(filesystem: PlatformFilesystemRecord): Item {
  const ready = filesystem.status === 'ready' && !!filesystem.bucketName;
  return {
    id: filesystem.id,
    status: filesystem.status,
    environmentId: filesystem.environmentId,
    ...(ready ? { action: 'files' as const } : {}),
    cells: [clean(filesystem.name ?? filesystem.id), clean(filesystem.status)],
    details: [
      ['ID', clean(filesystem.id)],
      ['Status', clean(filesystem.status)],
      ['Provider', orDash(filesystem.provider)],
      ['Bucket', orDash(filesystem.bucketName)],
      ['Created', formatWhen(filesystem.createdAt)],
      ['Updated', formatWhen(filesystem.updatedAt)],
      ...(filesystem.error ? [['Error', clean(filesystem.error)] as [string, string]] : []),
      ...(ready ? [] : [['Files', 'Browsable once the file system is ready.'] as [string, string]]),
    ],
  };
}

function sandboxItem(sandbox: PlatformSandboxRecord): Item {
  const record = sandbox as PlatformSandboxRecord & Record<string, unknown>;
  const ports = Array.isArray(record.publicPorts) ? record.publicPorts.map(clean).join(', ') : '';
  return {
    id: sandbox.id,
    status: sandbox.status,
    environmentId: sandbox.environmentId,
    cells: [clean(sandbox.id), clean(sandbox.status), formatAgo(sandbox.createdAt)],
    details: [
      ['ID', clean(sandbox.id)],
      ['Status', clean(sandbox.status)],
      ['Provider', orDash(sandbox.provider)],
      ['Public ports', ports || 'none'],
      ['Ready', formatTime(typeof record.readyAt === 'string' ? record.readyAt : null)],
      ['Destroyed', formatTime(typeof record.destroyedAt === 'string' ? record.destroyedAt : null)],
      ['Created', formatWhen(sandbox.createdAt)],
      ...(sandbox.error ? [['Error', clean(sandbox.error)] as [string, string]] : []),
      ['Commands', 'Not run from here.'],
    ],
  };
}

function browserItem(session: PlatformBrowserSession): Item {
  return {
    id: session.id,
    status: session.status,
    environmentId: session.environmentId,
    action: 'recordings',
    cells: [clean(session.id), clean(session.status), formatAgo(session.startedAt)],
    details: [
      ['ID', clean(session.id)],
      ['Status', clean(session.status)],
      ['Provider', `${clean(session.provider)} · ${orDash(session.region)}`],
      ['Ended', session.endedAt ? `${formatTime(session.endedAt)} (${orDash(session.endReason)})` : '—'],
      ['Idle timeout', `${session.idleTimeoutSeconds}s`],
      ['Max duration', session.maxDurationSeconds ? `${session.maxDurationSeconds}s` : 'none'],
      ['Viewport', session.viewport ? `${session.viewport.width}×${session.viewport.height}` : 'default'],
      ['Stealth', session.stealth ? 'yes' : 'no'],
      ['Recording', session.recording ? 'yes' : 'no'],
      ['Started', formatWhen(session.startedAt)],
      ...(session.error ? [['Error', clean(session.error)] as [string, string]] : []),
      ['Live view', 'Not opened from here.'],
    ],
  };
}

function memoryItem(instance: PlatformMemoryInstance, environment: string): Item {
  return {
    id: instance.id,
    status: instance.status,
    cells: [clean(instance.name), clean(instance.status), environment],
    details: [
      ['ID', clean(instance.id)],
      ['Status', clean(instance.status)],
      ['Scope', instance.environmentId ? `environment ${environment}` : 'project'],
      ['Region', orDash(instance.region)],
      ['Created', formatWhen(instance.createdAt)],
      ['Updated', formatWhen(instance.updatedAt)],
      ...(instance.error ? [['Error', clean(instance.error)] as [string, string]] : []),
    ],
  };
}

function knowledgeItem(instance: PlatformKnowledgeInstance): Item {
  return {
    id: instance.id,
    status: instance.status,
    cells: [clean(instance.id), clean(instance.status), orDash(instance.region)],
    details: [
      ['ID', clean(instance.id)],
      ['Status', clean(instance.status)],
      ['Database', orDash(instance.projectDatabaseId)],
      ['Region', orDash(instance.region)],
      ['Created', formatWhen(instance.createdAt)],
      ['Updated', formatWhen(instance.updatedAt)],
      ...(instance.error ? [['Error', clean(instance.error)] as [string, string]] : []),
    ],
  };
}
