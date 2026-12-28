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
  PlatformSandboxRecord,
} from '@mastra/platform';
import { colorFor, hbar, stackedBar } from '../components/charts.js';
import { errorState, stateView } from '../components/chrome.js';
import type { ViewState } from '../components/chrome.js';
import { chipAt, environmentChips } from '../components/environment-chips.js';
import type { EnvironmentChip } from '../components/environment-chips.js';
import { isKey } from '../components/keys.js';
import { Screen } from '../components/screen.js';
import type { Env } from '../components/screen.js';
import { block, columns, fitLine, paint, rule } from '../components/style.js';
import { redactText, safeText } from '../conversation.js';
import { fit, formatAgo, formatTime, formatWhen, maxPayloadCharacters, wrapLines } from '../format.js';
import type { WorkspaceScope } from '../navigation.js';
import { PlatformKey } from '../platform-key.js';
import type { Theme } from '../theme.js';
import { deployLifecycle, healthColor, healthGlyph, healthStrip } from './infrastructure-charts.js';
import { SandboxView } from './sandbox.js';
import type { SandboxReach, TerminalSurface } from './sandbox.js';

export type CategoryId = 'environments' | 'deploys' | 'databases' | 'filesystems' | 'sandboxes' | 'browsers';

const categories: {
  id: CategoryId;
  label: string;
  noun: string;
  environment: boolean;
  columns: number[];
  header: string[];
}[] = [
  // prettier-ignore
  { id: 'deploys', label: 'Deploys', noun: 'deploys', environment: true, columns: [10, 8, 16, 12], header: ['status', 'id', 'branch', 'created'] },
  // prettier-ignore
  { id: 'filesystems', label: 'File systems', noun: 'file systems', environment: true, columns: [14, 13], header: ['name', 'status'] },
  // prettier-ignore
  { id: 'sandboxes', label: 'Sandboxes', noun: 'sandboxes', environment: true, columns: [12, 13, 12], header: ['id', 'status', 'created'] },
  // prettier-ignore
  { id: 'browsers', label: 'Browsers', noun: 'browser sessions', environment: true, columns: [10, 9, 12], header: ['id', 'status', 'started'] },
  // prettier-ignore
  { id: 'databases', label: 'Databases', noun: 'databases', environment: false, columns: [12, 7, 13, 14], header: ['name', 'kind', 'status', 'scope'] },
  // prettier-ignore
  { id: 'environments', label: 'Environments', noun: 'environments', environment: false, columns: [16, 11, 7], header: ['name', 'type', 'region'] },
];

/** Statuses that change on their own; while one is on screen the panel re-reads itself. */
const transitional = new Set(['provisioning', 'queued', 'uploading', 'starting', 'building', 'deploying']);

type Action = 'logs' | 'files' | 'recordings' | 'use' | 'sandbox';

/** One row, already reduced to terminal-safe text, so rendering never sees raw records. */
export interface Item {
  id: string;
  status: string;
  cells: string[];
  details: [string, string][];
  action?: Action;
  environmentId?: string;
  /** When it was created or started, for the health history. */
  at?: string | null;
  /** Deploys draw their progress through the build stages over their details. */
  kind?: 'deploy';
  /** Who runs it, for a sandbox's page. */
  provider?: string;
  /** Short names drawn as chips over the details, such as an environment's variable names. */
  chips?: string[];
  /** A small bar after the cells, when the list draws one: see {@link Gauge}. */
  gauge?: Gauge;
}

/** Theme colors a gauge segment can take, so rows are built without a theme. */
export type Tone = 'success' | 'error' | 'warning' | 'muted' | 'accent' | 'highlight' | 'secondary' | 'borderMuted';

/**
 * A bar drawn in a list row. `share` splits the full width by the segments (pass/fail of one
 * experiment); `size` draws the segments as long as their total, against the longest row in the list.
 */
export interface Gauge {
  scale: 'share' | 'size';
  segments: { value: number; tone: Tone }[];
}

/** One gauge as `width` cells: a split bar, or a bar sized against `max` on a faint track. */
export function gaugeCells(gauge: Gauge | undefined, width: number, max: number, theme: Theme): string {
  const total = gauge ? gauge.segments.reduce((sum, segment) => sum + Math.max(0, segment.value), 0) : 0;
  if (!gauge || total <= 0 || width <= 0) return ' '.repeat(Math.max(0, width));
  const length = gauge.scale === 'share' ? width : Math.max(1, Math.round((total / Math.max(total, max)) * width));
  const segments = gauge.segments.map(segment => ({ value: Math.max(0, segment.value), color: theme[segment.tone] }));
  return stackedBar(segments, length) + paint('·'.repeat(width - length), { color: theme.borderMuted });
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
 * failures. Nothing here provisions, deletes or restarts anything. The one way in is a ready sandbox's
 * page, which reads its stats and opens Neovim or a shell in it when asked.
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
  /** Where the last render put the environment chips on the status line. */
  #chips: EnvironmentChip[] = [];
  /** The environment list's own state while it loads or when it failed, from the workspace. */
  #environmentState?: ViewState = { kind: 'loading', message: 'Loading environments…' };
  /** The highlighted row of the environment picker shown before an environment is chosen. */
  #pickerCursor = 0;
  /** Where the last render put the picker's rows, so clicks can land on them. */
  #pickerLayout?: { top: number; count: number };
  /** Whether the health strip shows over listings; `g` hides it for more rows. */
  #graphs = true;
  /** The open API key field, from `k`. */
  #keyEditor?: ReturnType<PlatformKey['editor']>;
  /** Bumped when the API key changes, so file systems reopen with it. */
  #keyVersion = 0;
  /** Each sandbox page opened, kept so its Neovim and shell survive going back to the list. */
  #sandboxes = new Map<string, SandboxView>();
  /** The sandbox page on screen. */
  #sandbox?: SandboxView;

  constructor(
    env: Env,
    private readonly project: MastraProject,
    scope: WorkspaceScope,
    /** Changes the workspace's environment, as the environment chips and picker do. */
    private readonly onScope: (scope: WorkspaceScope) => void = () => {},
    /** File systems and browser sessions are read through the workspace proxy, which needs an API key. */
    private readonly key: PlatformKey = new PlatformKey(project),
    /** How a sandbox page reaches its sandbox; without it, sandboxes only list. */
    private readonly sandboxReach?: SandboxReach,
  ) {
    super(env);
    this.#scope = scope;
    key.onChange(() => {
      this.#keyVersion++;
      for (const listing of [...this.#listings.keys()])
        if (listing.startsWith('browsers')) this.#listings.delete(listing);
      if (this.#files) {
        const { filesystemId, name, path } = this.#files;
        this.#files = { filesystemId, name, path, cursors: [undefined], cursor: 0 };
      }
      if (this.#attached) this.#attachRequest++;
      this.changed();
    });
    this.changed();
  }

  /** Whether what's on screen is read through the workspace proxy, so `k` sets the key for it. */
  #proxied(): boolean {
    return Boolean(this.#files) || this.#category === 'browsers' || this.#category === 'filesystems';
  }

  /** Reads and polling happen only while this section is on screen. */
  set visible(visible: boolean) {
    this.#visible = visible;
    this.#showSandbox(this.#sandbox);
    this.changed();
  }

  /** A sandbox page's Neovim or shell is on screen and takes every key but the way back and quit. */
  get capturesKeys(): boolean {
    return Boolean(this.#sandbox?.capturesKeys);
  }

  /** Whether a sandbox page is on screen. */
  get sandboxOpen(): boolean {
    return Boolean(this.#sandbox);
  }

  /** The sandbox page's terminal on screen, for mouse reports. */
  get terminal(): TerminalSurface | undefined {
    return this.#sandbox?.terminal;
  }

  /** Ctrl+\\: from a sandbox's Neovim or shell back to its page, leaving them running. */
  release() {
    this.#sandbox?.release();
    this.changed();
  }

  /** Unsaved buffers in any sandbox page's Neovim; see `EditorView.settleUnsaved`. */
  settleUnsaved(): Promise<void> | undefined {
    const settling = [...this.#sandboxes.values()]
      .map(view => view.settleUnsaved())
      .filter((promise): promise is Promise<void> => Boolean(promise));
    return settling.length ? Promise.all(settling).then(() => undefined) : undefined;
  }

  #showSandbox(view: SandboxView | undefined) {
    for (const other of this.#sandboxes.values()) other.visible = other === view && this.#visible;
    this.#sandbox = view;
  }

  #openSandbox(item: Item) {
    if (!this.sandboxReach) return;
    let view = this.#sandboxes.get(item.id);
    if (!view) {
      view = new SandboxView(
        this.env,
        { id: item.id, status: item.status, ...(item.provider ? { provider: item.provider } : {}) },
        this.sandboxReach,
      );
      this.#sandboxes.set(item.id, view);
    }
    this.#showSandbox(view);
  }

  override dispose(): void {
    for (const view of this.#sandboxes.values()) view.dispose();
    this.#sandboxes.clear();
    this.#sandbox = undefined;
    super.dispose();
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
    this.#pickerCursor = Math.min(this.#pickerCursor, Math.max(0, environments.length - 1));
    this.env.invalidate();
  }

  /** Whether the workspace's environment list is still loading or failed (undefined once listed). */
  set environmentState(state: ViewState | undefined) {
    this.#environmentState = state;
    this.env.invalidate();
  }

  #use(environment: PlatformEnvironment | undefined) {
    if (!environment || environment.id === this.#scope.environmentId) return;
    this.onScope({ environmentId: environment.id, environmentName: environment.name });
  }

  /** `e` moves to the next environment, wrapping, so an environment category never needs Ctrl+K. */
  #nextEnvironment() {
    const environments = this.#environments;
    if (!environments.length) return;
    const index = environments.findIndex(item => item.id === this.#scope.environmentId);
    this.#use(environments[(index + 1) % environments.length]);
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
    this.#showSandbox(undefined);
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
        return {
          items: result.sandboxes.map(sandbox => sandboxItem(sandbox, Boolean(this.sandboxReach))),
          hasMore: result.hasMore,
          total: result.total,
        };
      }
      case 'browsers': {
        await this.key.ready;
        const result = await this.key.project.browsers.listPage(environmentId!, { page: page + 1, signal });
        return { items: result.browserSessions.map(browserItem), hasMore: result.hasMore };
      }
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
          const failure = category === 'browsers' ? this.key.failure(error, 'Browser sessions') : errorState(error);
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
          : this.key.ready
              .then(() => this.key.project.browsers.recordings(item.id))
              .then(recordings =>
                recordings.length
                  ? { lines: recordings.map(recordingLine) }
                  : { state: { kind: 'empty', message: 'This session has no recordings.' } as ViewState },
              );
      request
        .then(result => done({ state: undefined, lines: undefined, ...result }))
        .catch(error =>
          done({
            state: item.action === 'logs' ? errorState(error) : this.key.failure(error, 'Browser sessions'),
            lines: undefined,
          }),
        );
      return () => controller.abort();
    });

    const files = this.#files;
    this.effect('files-open', [files?.filesystemId, this.refreshes, this.#keyVersion], () => {
      if (!files) return;
      let cancelled = false;
      this.key.ready
        .then(() => this.key.project.inspectFilesystem(files.filesystemId))
        .then(inspector => {
          if (cancelled || this.#files?.filesystemId !== files.filesystemId) return;
          this.#files = { ...this.#files, inspector, openState: undefined };
          this.changed();
        })
        .catch(error => {
          if (cancelled || this.#files?.filesystemId !== files.filesystemId) return;
          this.#files = { ...this.#files, openState: this.key.failure(error, 'File systems') };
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
            this.#files = { ...this.#files, listState: this.key.failure(error, 'File systems') };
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
          this.#files = { ...this.#files, previewState: this.key.failure(error, 'File systems') };
          this.changed();
        });
      return () => controller.abort();
    });
  }

  handleKey(data: string): boolean {
    if (this.#keyEditor) {
      if (isKey(data, 'escape')) this.#keyEditor = undefined;
      else if (!this.#keyEditor.field.handleKey(data)) return !isKey(data, 'tab');
      this.changed();
      return true;
    }
    if (data === 'k' && this.#proxied()) {
      this.#keyEditor = this.key.editor(() => (this.#keyEditor = undefined));
      this.changed();
      return true;
    }
    if (this.#files) return this.#filesKey(data);
    if (this.#sandbox) {
      if (this.#sandbox.handleKey(data)) return true;
      if (!isKey(data, 'escape')) return false;
      this.#showSandbox(undefined);
      this.changed();
      return true;
    }
    if (!this.#key()) return this.#pickerKey(data);
    if (data === 'g') {
      this.#graphs = !this.#graphs;
      this.changed();
      return true;
    }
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
      if (item.action === 'use') this.#use(this.#environments.find(environment => environment.id === item.id));
      else if (item.action === 'files') {
        this.#files = { filesystemId: item.id, name: item.cells[0]!, path: '/', cursors: [undefined], cursor: 0 };
      } else if (item.action === 'sandbox') this.#openSandbox(item);
      else {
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
    else if (data === 'e' && this.#definition().environment) this.#nextEnvironment();
    else return isKey(data, 'tab') || /^[0-9]$/.test(data) ? false : /^[\x20-\x7e]$/.test(data);
    this.changed();
    return true;
  }

  /** Before an environment is chosen, an environment category lists the environments to pick from. */
  #pickerKey(data: string): boolean {
    const last = this.#environments.length - 1;
    if (isKey(data, 'escape')) return false;
    if (isKey(data, 'left') || isKey(data, 'right')) {
      const index = categories.findIndex(item => item.id === this.#category);
      const next = Math.max(0, Math.min(categories.length - 1, index + (isKey(data, 'left') ? -1 : 1)));
      this.#category = categories[next]!.id;
    } else if (isKey(data, 'up')) this.#pickerCursor = Math.max(0, this.#pickerCursor - 1);
    else if (isKey(data, 'down')) this.#pickerCursor = Math.max(0, Math.min(last, this.#pickerCursor + 1));
    else if (isKey(data, 'enter')) this.#use(this.#environments[this.#pickerCursor]);
    else if (data === 'e') this.#nextEnvironment();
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
    if (this.#files || this.#sandbox) return false;
    const layout = this.#listLayout;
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
    if (row === 1) {
      const chip = chipAt(this.#chips, col);
      if (!chip) return false;
      this.#use(chip.environment);
      this.changed();
      return true;
    }
    const picker = this.#pickerLayout;
    if (picker) {
      if (row < picker.top || row >= picker.top + picker.count) return false;
      const index = row - picker.top;
      if (index === this.#pickerCursor) this.#use(this.#environments[index]);
      else this.#pickerCursor = index;
      this.changed();
      return true;
    }
    if (!layout || col >= layout.listWidth) return false;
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
    if (this.#files || this.#sandbox) return false;
    if (this.#listLayout && col < this.#listLayout.listWidth) this.#select(this.#cursor() + direction);
    else this.#detailScroll = Math.max(0, this.#detailScroll + direction * 3);
    this.changed();
    return true;
  }

  render(width: number, height: number, focused: boolean): string[] {
    if (this.#sandbox) return this.#sandbox.render(width, height, focused);
    const editor = this.#keyEditor;
    if (!editor) return this.#render(width, height);
    const { theme } = this.env;
    const lines = [
      rule(width, theme.accent),
      ` ${paint(`${editor.label} › `, { color: theme.accent })}${editor.field.render(width - editor.label.length - 4, focused, theme)}`,
      rule(width, theme.accent),
      fitLine(paint(`${editor.help} · Enter ${editor.action} · Esc cancel`, { color: theme.muted }), width),
    ];
    const screen = this.#render(width, Math.max(2, height - lines.length));
    return block([...screen.slice(0, -1), ...lines, screen.at(-1)!], height);
  }

  #render(width: number, height: number): string[] {
    const { theme } = this.env;
    this.#height = height;
    this.#listLayout = undefined;
    this.#pickerLayout = undefined;
    this.#chips = [];
    if (this.#files) return block(this.#renderFiles(width, height), height);
    const definition = this.#definition();
    const key = this.#key();
    const listing = key ? this.#listings.get(key) : undefined;
    const items = listing?.items ?? [];
    const cursor = this.#cursor();
    const tabs = tabLine(theme, width, this.#category, this.#listings, this.#scope.environmentId);
    this.#tabsCompact = categories.map(item => item.label).join('  ').length + 2 > width;
    const using = this.#scope.environmentName ?? this.#scope.environmentId;
    const scopeText = definition.environment ? '' : 'Project-wide';
    const usingText = this.#category === 'environments' && using ? ` · using ${clean(using)}` : '';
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
    const statusText = `${scopeText}${count}${usingText}${pages}${updated}${loading}`;
    let status: string;
    if (definition.environment && this.#environments.length) {
      const chips = environmentChips(theme, width, this.#environments, this.#scope.environmentId, {
        suffix: key ? statusText : '',
      });
      this.#chips = chips.chips;
      status = chips.line;
    } else status = fitLine(paint(statusText.replace(/^ · /, ''), { color: theme.muted }), width);
    const stale = listing?.staleReason
      ? wrapLines(`● Stale: refresh failed — ${listing.staleReason}`, width - 1)
          .slice(0, 2)
          .map(line => fitLine(paint(line, { color: theme.error }), width))
      : [];

    // Environments are always ready; their strip would say nothing, so it isn't drawn.
    const health =
      this.#graphs && key && key !== 'environments' && height >= 18 && !(listing?.state && !items.length)
        ? healthStrip(items, width, theme)
        : [];
    const above = stale.length + health.length;
    const bodyHeight = Math.max(1, height - 4 - above);
    let body: string[];
    if (!key) body = this.#picker(width, bodyHeight, 3 + stale.length);
    else if (listing?.state && !items.length) {
      body = stateView(theme, width, listing.state);
    } else {
      const listWidth = Math.max(28, Math.min(56, Math.floor(width * 0.45)));
      const detailWidth = Math.max(1, width - listWidth - 3);
      const hasHeader = Boolean(definition.header);
      const start = listWindowStart(cursor, items.length, bodyHeight, hasHeader);
      this.#listLayout = {
        top: 3 + above + (hasHeader ? 1 : 0),
        start,
        count: Math.max(0, Math.min(Math.max(1, bodyHeight - (hasHeader ? 1 : 0)), items.length - start)),
        listWidth,
      };
      const list = itemList(theme, items, cursor, definition.columns, listWidth, bodyHeight, definition.header, true);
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
    let hints = [
      '←→ category',
      '↑↓ select',
      items[cursor]?.action === 'logs' ? 'Enter logs' : '',
      items[cursor]?.action === 'files' ? 'Enter browse files' : '',
      items[cursor]?.action === 'sandbox' ? 'Enter stats, Neovim and terminal' : '',
      items[cursor]?.action === 'recordings' ? 'Enter recordings' : '',
      items[cursor]?.action === 'use' ? 'Enter use environment' : '',
      this.#proxied() ? 'k API key' : '',
      !key && this.#environments.length ? 'Enter choose' : '',
      definition.environment && this.#environments.length > 1 ? 'e next environment' : '',
      listing?.hasMore ? 'n next page' : '',
      listing && listing.page > 0 ? 'p previous page' : '',
      'PgUp/PgDn scroll',
      this.#attached ? 'Esc close' : 'Esc navigation',
    ]
      .filter(Boolean)
      .join(' · ');
    // The graphs toggle is a nicety: it shows only where the essential hints leave room.
    const graphsHint = key && items.length >= 2 ? ' · g graphs' : '';
    if (graphsHint && hints.length + graphsHint.length <= width) hints += graphsHint;
    return block(
      [
        tabs,
        status,
        ...stale,
        ...health,
        '',
        ...block(body, bodyHeight),
        fitLine(paint(hints, { color: theme.muted }), width),
      ],
      height,
    );
  }

  /** An environment category's body until an environment is chosen: the environments to choose from. */
  #picker(width: number, height: number, top: number): string[] {
    const { theme } = this.env;
    const noun = this.#definition().noun;
    if (!this.#environments.length)
      return stateView(
        theme,
        width,
        this.#environmentState ?? {
          kind: 'empty',
          message: `This project has no environments yet, so it has no ${noun}. Deploying creates one (\`mastra deploy\`).`,
        },
      );
    const lines = [fitLine(paint(`Choose the environment to show ${noun} for:`, { color: theme.secondary }), width)];
    const count = Math.max(0, Math.min(this.#environments.length, height - 1));
    this.#pickerLayout = { top: top + 1, count };
    this.#environments.slice(0, count).forEach((environment, index) => {
      const selected = index === this.#pickerCursor;
      const text = `${selected ? '›' : ' '} ${clean(environment.name)}  ${paint(
        [environment.type, environment.region].filter(Boolean).map(clean).join(' · '),
        { color: theme.muted },
      )}`;
      lines.push(fitLine(selected ? paint(text, { color: theme.accent, bold: true }) : text, width));
    });
    return lines;
  }

  #detail(item: Item | undefined, width: number, height: number): string[] {
    const { theme } = this.env;
    if (!item) return [];
    const inUse = item.action === 'use' && item.id === this.#scope.environmentId;
    const lines: string[] =
      item.kind === 'deploy'
        ? [deployLifecycle(item.status, width, theme), '']
        : item.action === 'use'
          ? [
              fitLine(
                inUse
                  ? paint(' ◆ in use ', { color: theme.accent, inverse: true, bold: true }) +
                      paint('  Deploys, file systems and the rest read from here', { color: theme.muted })
                  : paint(' ◇ not in use ', { color: theme.muted, inverse: true }) +
                      paint('  Enter switches to it', { color: theme.muted }),
                width,
              ),
              '',
            ]
          : [
              fitLine(
                paint(` ${healthGlyph(item.status)} ${item.status} `, {
                  color: healthColor(item.status, theme),
                  inverse: true,
                  bold: true,
                }) + (item.at ? paint(`  ${formatAgo(item.at)}`, { color: theme.muted }) : ''),
                width,
              ),
              '',
            ];
    if (item.chips?.length) {
      lines.push(
        ...wrapLines(
          item.chips
            .map(chip => paint(` ${chip} `, { color: theme.secondary, background: theme.toolBackground }))
            .join(' '),
          width,
        ),
        '',
      );
    }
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
      'k API key',
      'Esc close files',
    ]
      .filter(Boolean)
      .join(' · ');
    const summary = files.inspector && !files.openState ? directorySummary(entries, width, theme) : '';
    return [status, summary, ...block(body, bodyHeight), '', fitLine(paint(hints, { color: theme.muted }), width)];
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
  /** Mark each row with a glyph for its status (● ◌ ✕ ○), readable without color. */
  glyphs = false,
  /** Draws each row's gauge in a column this wide after the cells, when it fits. */
  gaugeWidth = 0,
): string[] {
  const cellsWidth = 3 + widths.reduce((sum, cell) => sum + cell + 1, 0);
  // The gauge narrows to the room left after the cells, and is left out below six cells.
  gaugeWidth = Math.min(gaugeWidth, width - cellsWidth);
  const gauges = gaugeWidth >= 6 && items.some(item => item.gauge);
  const max = Math.max(
    0,
    ...items.map(item => (item.gauge?.scale === 'size' ? item.gauge.segments.reduce((sum, s) => sum + s.value, 0) : 0)),
  );
  const head = header
    ? [
        fitLine(
          paint(
            `   ${header
              .slice(0, gauges ? undefined : widths.length)
              .map((cell, i) => fit(cell, widths[i] ?? gaugeWidth))
              .join(' ')}`,
            { color: theme.muted },
          ),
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
        paint(`${glyphs ? healthGlyph(item.status) : '●'} `, { color: healthColor(item.status, theme), background }) +
        paint(fit(first, firstWidth), { color: isCursor ? theme.accent : theme.text, bold: isCursor, background }) +
        paint(
          Array.from(
            { length: Math.max(rest.length, widths.length - 1) },
            (_, i) => ` ${fit(rest[i] ?? '', widths[i + 1] ?? 10)}`,
          ).join(''),
          {
            color: theme.secondary,
            background,
          },
        ) +
        (gauges ? paint(' ', { background }) + gaugeCells(item.gauge, gaugeWidth, max, theme) : ''),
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
  // Files carry a bar of their size against the biggest on the page, when there's room.
  const biggest = Math.max(0, ...entries.map(entry => (entry.type === 'file' ? (entry.size ?? 0) : 0)));
  const barWidth = width >= 40 && biggest > 0 ? 6 : 0;
  return entries.slice(start, start + height).map((entry, index) => {
    const isCursor = start + index === cursor;
    const background = isCursor ? theme.selectedBackground : undefined;
    const name = clean(entry.type === 'directory' ? `${entry.name}/` : entry.name);
    const size = entry.type === 'file' ? bytes(entry.size) : '';
    const bar = entry.type === 'file' && biggest > 0 && entry.size ? hbar(entry.size / biggest, barWidth) : '';
    return fitLine(
      paint(isCursor ? '▸ ' : '  ', { color: theme.accent, background }) +
        paint(entry.type === 'directory' ? '▪ ' : '· ', {
          color: entry.type === 'directory' ? theme.highlight : colorFor(fileKind(entry.name), theme.palette),
          background,
        }) +
        paint(fit(name, Math.max(1, width - 15 - (barWidth ? barWidth + 1 : 0))), {
          color: entry.type === 'directory' ? theme.highlight : isCursor ? theme.accent : theme.text,
          bold: isCursor,
          background,
        }) +
        (barWidth
          ? paint(` ${bar.padEnd(barWidth)}`, { color: colorFor(fileKind(entry.name), theme.palette), background })
          : '') +
        paint(` ${size.padStart(10)}`, { color: theme.muted, background }),
      width,
    );
  });
}

/** A file's kind for coloring: its extension, or `file` without one. */
function fileKind(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : 'file';
}

/** What the page of a directory holds: folders, files, their total size by kind, and the biggest. */
function directorySummary(entries: FilesystemDirectoryPage['entries'], width: number, theme: Theme): string {
  const folders = entries.filter(entry => entry.type === 'directory').length;
  const files = entries.filter(entry => entry.type === 'file');
  if (!entries.length) return '';
  const total = files.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
  const kinds = new Map<string, number>();
  for (const entry of files)
    kinds.set(fileKind(entry.name), (kinds.get(fileKind(entry.name)) ?? 0) + (entry.size ?? 0));
  const sorted = [...kinds].filter(([, size]) => size > 0).sort((a, b) => b[1] - a[1]);
  const biggest = files.reduce<(typeof files)[number] | undefined>(
    (top, entry) => ((entry.size ?? 0) > (top?.size ?? -1) ? entry : top),
    undefined,
  );
  const counts = paint(
    `${folders} ${folders === 1 ? 'folder' : 'folders'} · ${files.length} ${files.length === 1 ? 'file' : 'files'}${total ? ` · ${bytes(total)}` : ''}`,
    { color: theme.secondary },
  );
  const mix = sorted.length
    ? `  ${stackedBar(
        sorted.map(([kind, value]) => ({ value, color: colorFor(kind, theme.palette) })),
        Math.min(16, Math.max(6, sorted.length * 3)),
      )} ${sorted
        .slice(0, 4)
        .map(([kind]) => paint(`● ${kind}`, { color: colorFor(kind, theme.palette) }))
        .join(' ')}`
    : '';
  const top =
    biggest && files.length > 1 && biggest.size
      ? paint(`  biggest ${clean(biggest.name)}`, { color: theme.muted })
      : '';
  return fitLine(` ${counts}${mix}${top}`, width);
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
    action: 'use',
    chips: names?.map(clean),
    details: [
      ['ID', clean(environment.id)],
      ['Type', clean(environment.type)],
      ['Region', orDash(environment.region)],
      ['Branch', orDash(environment.branch)],
      ['Server URL', orDash(environment.customServerUrl ?? environment.instanceUrl)],
      [
        'Variables',
        names === undefined ? 'not returned' : names.length ? `${names.length} set, values hidden` : 'none',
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
    at: deploy.createdAt,
    kind: 'deploy',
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
    at: database.createdAt,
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
    at: filesystem.createdAt,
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

function sandboxItem(sandbox: PlatformSandboxRecord, reachable: boolean): Item {
  const record = sandbox as PlatformSandboxRecord & Record<string, unknown>;
  const ports = Array.isArray(record.publicPorts) ? record.publicPorts.map(clean).join(', ') : '';
  const ready = reachable && sandbox.status === 'ready';
  return {
    id: sandbox.id,
    status: sandbox.status,
    environmentId: sandbox.environmentId,
    provider: clean(sandbox.provider),
    ...(ready ? { action: 'sandbox' as const } : {}),
    at: sandbox.createdAt,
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
      [
        'Inside',
        ready
          ? 'Enter shows live CPU, memory, disk and processes, with Neovim and a terminal a key away.'
          : reachable
            ? 'Stats, Neovim and a terminal once the sandbox is ready.'
            : 'Not reachable from here.',
      ],
    ],
  };
}

function browserItem(session: PlatformBrowserSession): Item {
  return {
    id: session.id,
    status: session.status,
    environmentId: session.environmentId,
    at: session.startedAt,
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
