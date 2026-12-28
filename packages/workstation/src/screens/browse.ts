import { errorState, stateView } from '../components/chrome.js';
import type { ViewState } from '../components/chrome.js';
import { isKey } from '../components/keys.js';
import { Screen } from '../components/screen.js';
import { block, columns, fitLine, paint, rule } from '../components/style.js';
import type { TextField } from '../components/text-field.js';
import { safeText } from '../conversation.js';
import { formatAgo, wrapLines } from '../format.js';
import type { Theme } from '../theme.js';
import { clean, itemList, listWindowStart } from './infrastructure.js';
import type { Item } from './infrastructure.js';

export interface BrowseRow extends Item {
  /** Breadcrumb name when the row is opened. */
  name: string;
  /** What Enter does; returning nothing means the row did its work in place. */
  open?: () => Level | void;
  /** Label for Enter in the hints. */
  openLabel?: string;
  /** Data shown under the details only after the user asks for it with Enter. */
  reveal?: (width: number) => string[];
  /** Extra detail lines, after the label/value pairs. */
  more?: (width: number) => string[];
  /** A picture of the row drawn over its details, such as a pass-rate meter. */
  hero?: (width: number) => string[];
}

/** What one read of a level returns: rows for a list, or lines for a document. */
export interface Loaded {
  rows?: BrowseRow[];
  lines?: (width: number) => string[];
  /** Cursor of the following page; `null` or absent when this is the last one. */
  next?: string | null;
  total?: number;
  /** A line about this page, such as a truncation or a running import. */
  note?: string;
  /** Re-read the level every poll interval while visible. */
  poll?: boolean;
}

export interface LevelKey {
  /** Raw key, such as `i`, or a key ID for `isKey`. */
  key: string;
  label: string;
  /** Opens a level for the selected row, or acts in place. Absent rows only reach keys with `always`. */
  run: (row: BrowseRow | undefined) => Level | void;
  /** The key works without a selected row. */
  always?: boolean;
  /** Shown only for rows it applies to. */
  applies?: (row: BrowseRow) => boolean;
}

/** One step of a drill-down. */
export interface Level {
  crumb: string;
  /** Plural noun for counts, such as `pages`. */
  noun: string;
  empty: string;
  widths?: number[];
  /** Muted column labels above the rows, aligned to `widths`. */
  header?: string[];
  load: (cursor: string | undefined, signal: AbortSignal) => Promise<Loaded>;
  keys?: LevelKey[];
  /** Read again when a deeper level closes, because what happened there can change this one. */
  rereadOnReturn?: boolean;
  /**
   * Typing filters the loaded rows by name and ID as you go, under a search line naming what it
   * searches (such as `providers`). Letters then go to the search, not to level keys.
   */
  search?: string;
  /**
   * Charts over the list, drawn from the loaded rows when the terminal is tall enough; `g` hides
   * and shows them. Kept short: the list keeps most of the room.
   */
  panel?: (rows: BrowseRow[], width: number, theme: Theme) => string[];
  /** A gauge column after the cells, drawing each row's `gauge`, with its column label. */
  gauge?: { width: number; label: string };
}

interface LevelState {
  spec: Level;
  /** Cursor of each page read so far; index is the page number. */
  cursors: (string | undefined)[];
  page: number;
  reloads: number;
  pending?: string;
  loaded?: string;
  data?: Loaded;
  state?: ViewState;
  staleReason?: string;
  loadedAt?: string;
  selectedId?: string;
  fallback: number;
  scroll: number;
  /** What the search line holds, on a level with `search`. */
  query: string;
}

function stateOf(spec: Level): LevelState {
  return { spec, cursors: [undefined], page: 0, reloads: 0, fallback: 0, scroll: 0, query: '' };
}

/** Every word of the query appears in the row's name or ID, ignoring case. */
function matches(row: BrowseRow, query: string): boolean {
  const text = `${row.name} ${row.id}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every(word => text.includes(word));
}

/**
 * Shared engine for read-only drill-downs (Knowledge, Memory): a stack of levels, each read a page at
 * a time with the service's cursor, selection kept by row ID, stale answers ignored, failures kept
 * beside the last good rows, and reads only while the section is visible.
 */
export abstract class BrowseScreen extends Screen {
  /** How often polling levels re-read while visible; tests shorten it. */
  static pollInterval = 5000;

  #visible = false;
  #stack: LevelState[];
  #revealed?: string;
  #height = 24;
  /** Where the last render put the visible list rows, so clicks can land on them. */
  #listLayout?: { top: number; start: number; count: number; listWidth: number };
  /** Charts over lists that draw them; `g` hides them for more rows. */
  #graphs = true;
  /** A text prompt owned by the section, such as a search. */
  protected editor?: { label: string; field: TextField; help: string; action?: string };
  /** Replaces the body, for example while a link from a conversation is resolved. */
  protected banner?: ViewState;

  constructor(env: ConstructorParameters<typeof Screen>[0], root: Level) {
    super(env);
    this.#stack = [stateOf(root)];
  }

  set visible(visible: boolean) {
    if (this.#visible === visible) return;
    this.#visible = visible;
    this.changed();
  }

  get visible(): boolean {
    return this.#visible;
  }

  /** The line under the status: what this section reads and what it never does. */
  protected abstract note(): string;

  /** What Esc does at the top level, where the section gives it back to the workspace. */
  protected get rootEscape(): string {
    return 'Esc navigation';
  }

  protected override onRefresh(): void {
    if (this.#visible) this.#current().reloads++;
  }

  #current(): LevelState {
    return this.#stack.at(-1)!;
  }

  protected depth(): number {
    return this.#stack.length;
  }

  protected push(spec: Level) {
    this.#stack.push(stateOf(spec));
    this.#revealed = undefined;
    this.changed();
  }

  /** Replaces the stack above the root with these levels. */
  protected reset(levels: Level[], keep = 1) {
    this.#stack = [...this.#stack.slice(0, keep), ...levels.map(stateOf)];
    this.#revealed = undefined;
    this.changed();
  }

  /** Replaces the top level, keeping the ones below it. */
  protected replace(spec: Level) {
    this.#stack[this.#stack.length - 1] = stateOf(spec);
    this.#revealed = undefined;
    this.changed();
  }

  protected override effects(): void {
    const current = this.#current();
    const token = `${current.page}:${current.reloads}`;
    this.effect('read', [this.#visible, current, token], () => {
      if (!this.#visible || current.loaded === token) return;
      const controller = new AbortController();
      current.pending = token;
      const kept = current.data;
      if (!kept) current.state = { kind: 'loading', message: `Loading ${current.spec.noun}…` };
      current.spec
        .load(current.cursors[current.page], controller.signal)
        .then(data => {
          if (current.pending !== token) return;
          const empty = data.rows ? !data.rows.length : false;
          Object.assign(current, {
            data,
            pending: undefined,
            loaded: token,
            staleReason: undefined,
            loadedAt: new Date().toISOString(),
            state: empty
              ? { kind: 'empty', message: current.page > 0 ? 'This page is empty.' : current.spec.empty }
              : undefined,
          });
          this.changed();
        })
        .catch(error => {
          if (current.pending !== token) return;
          const failure = this.failureState(error);
          Object.assign(current, { pending: undefined, loaded: token });
          if (kept && !current.state) current.staleReason = failure.message;
          else current.state = failure;
          this.changed();
        });
      // Leaving the level or the section aborts the read; a late answer is ignored.
      return () => {
        if (current.pending === token) current.pending = undefined;
        controller.abort();
      };
    });

    const polling = this.#visible && Boolean(current.data?.poll) && !this.banner;
    this.effect('poll', [polling, current], () => {
      if (!polling) return;
      const timer = setInterval(
        () => {
          current.reloads++;
          this.changed();
        },
        (this.constructor as typeof BrowseScreen).pollInterval,
      );
      return () => clearInterval(timer);
    });
  }

  #rows(): BrowseRow[] {
    const current = this.#current();
    const rows = current.data?.rows ?? [];
    return current.spec.search && current.query.trim() ? rows.filter(row => matches(row, current.query)) : rows;
  }

  /** Edits the search line of a searchable level; anything else is left to the list. */
  #searchKey(data: string): boolean {
    const current = this.#current();
    if (!current.spec.search) return false;
    let next: string | undefined;
    if (isKey(data, 'backspace')) next = current.query.slice(0, -1);
    else if (isKey(data, 'escape') && current.query) next = '';
    else if (data === '/') return true;
    // An empty search lets a lone digit through, so the workspace's section keys still work.
    else if (/^[\x20-\x7e]+$/.test(data) && !(current.query === '' && /^[ 0-9]$/.test(data)))
      next = current.query + data;
    if (next === undefined) return false;
    current.query = next;
    current.selectedId = undefined;
    current.fallback = 0;
    current.scroll = 0;
    this.#revealed = undefined;
    return true;
  }

  #cursor(): number {
    const current = this.#current();
    const rows = this.#rows();
    if (!rows.length) return 0;
    const index = current.selectedId ? rows.findIndex(row => row.id === current.selectedId) : -1;
    return index >= 0 ? index : Math.min(current.fallback, rows.length - 1);
  }

  /** The selected row of the top level. */
  protected selected(): BrowseRow | undefined {
    return this.#rows()[this.#cursor()];
  }

  #select(index: number) {
    const current = this.#current();
    const rows = this.#rows();
    if (!rows.length) return;
    const next = Math.max(0, Math.min(rows.length - 1, index));
    current.selectedId = rows[next]!.id;
    current.fallback = next;
    current.scroll = 0;
  }

  #page(step: 1 | -1) {
    const current = this.#current();
    if (current.pending) return;
    if (step === 1) {
      const next = current.data?.next;
      if (!next) return;
      current.cursors[current.page + 1] = next;
      current.cursors.length = current.page + 2;
      current.page++;
    } else {
      if (current.page === 0) return;
      current.page--;
    }
    current.data = undefined;
    current.selectedId = undefined;
    current.fallback = 0;
    current.scroll = 0;
    this.#revealed = undefined;
  }

  /** Reads the visible level again, for example after a write changed it. */
  protected refreshCurrent(): void {
    this.#current().reloads++;
    this.changed();
  }

  /** How a failed read shows; a section can explain a refusal it knows more about. */
  protected failureState(error: unknown): ViewState {
    return errorState(error);
  }

  /** Keys a section handles before the drill-down, such as `/` for search. */
  protected sectionKey(_data: string): boolean {
    return false;
  }

  handleKey(data: string): boolean {
    if (this.editor) {
      if (isKey(data, 'escape')) this.editor = undefined;
      else if (!this.editor.field.handleKey(data)) return !isKey(data, 'tab');
      this.changed();
      return true;
    }
    const consumed = this.#searchKey(data) || this.#key(data);
    if (consumed) this.changed();
    return consumed;
  }

  #key(data: string): boolean {
    const current = this.#current();
    const row = this.selected();
    const document = Boolean(current.data?.lines);
    // A level can claim ← for a row (a tree collapsing), before it means back.
    const own = isKey(data, 'left') ? this.#levelKey(data, row) : undefined;
    if (own) {
      const next = own.run(row);
      if (next) this.push(next);
      return true;
    }
    if (isKey(data, 'escape') || isKey(data, 'left')) {
      if (this.#revealed) this.#revealed = undefined;
      else if (this.#stack.length > 1) {
        this.#stack.pop();
        if (this.#current().spec.rereadOnReturn) this.#current().reloads++;
      } else return false;
      return true;
    }
    if (this.sectionKey(data)) return true;
    if (isKey(data, 'up')) {
      if (document) current.scroll = Math.max(0, current.scroll - 1);
      else this.#select(this.#cursor() - 1);
    } else if (isKey(data, 'down')) {
      if (document) current.scroll++;
      else this.#select(this.#cursor() + 1);
    } else if (isKey(data, 'pageUp')) current.scroll = Math.max(0, current.scroll - this.#pageSize());
    else if (isKey(data, 'pageDown')) current.scroll += this.#pageSize();
    else if (isKey(data, 'enter')) {
      if (!row || document) return true;
      current.scroll = 0;
      if (row.reveal && !row.open) this.#revealed = this.#revealed === row.id ? undefined : row.id;
      else {
        const next = row.open?.();
        if (next) this.push(next);
      }
    } else if (data === 'n') this.#page(1);
    else if (data === 'p') this.#page(-1);
    else if (data === 'r') current.reloads++;
    else if (data === 'g' && current.spec.panel && !document) this.#graphs = !this.#graphs;
    else {
      const extra = this.#levelKey(data, row);
      if (extra) {
        const next = extra.run(row);
        if (next) this.push(next);
        return true;
      }
      return isKey(data, 'tab') || isKey(data, 'right') || /^[0-9]$/.test(data) ? false : /^[\x20-\x7e]$/.test(data);
    }
    return true;
  }

  #levelKey(data: string, row: BrowseRow | undefined): LevelKey | undefined {
    return this.#current().spec.keys?.find(
      item => (item.key.length === 1 ? data === item.key : isKey(data, item.key as never)) && this.#applies(item, row),
    );
  }

  /** Selects the row with this ID on the top level, once it is loaded if it isn't yet. */
  protected selectRow(id: string): void {
    this.#current().selectedId = id;
    this.changed();
  }

  #applies(item: LevelKey, row: BrowseRow | undefined): boolean {
    if (!row) return Boolean(item.always);
    return item.applies ? item.applies(row) : true;
  }

  /** A click selects the row under it; a second click on the selected row opens it, like Enter. */
  click(row: number, col: number): boolean {
    if (this.editor) return false;
    const layout = this.#listLayout;
    if (!layout || col >= layout.listWidth) return false;
    if (row < layout.top || row >= layout.top + layout.count) return false;
    const index = layout.start + (row - layout.top);
    if (!this.#rows()[index]) return false;
    if (index === this.#cursor()) this.#key('\r');
    else this.#select(index);
    this.changed();
    return true;
  }

  /** The wheel moves the selection over the list, and scrolls over a document or the detail pane. */
  wheel(direction: 1 | -1, _row: number, col: number): boolean {
    if (this.editor) return false;
    const current = this.#current();
    if (this.#listLayout && col < this.#listLayout.listWidth) this.#select(this.#cursor() + direction);
    else current.scroll = Math.max(0, current.scroll + direction * 3);
    this.changed();
    return true;
  }

  #pageSize() {
    return Math.max(1, this.#height - 6);
  }

  render(width: number, height: number, focused: boolean): string[] {
    const { theme } = this.env;
    this.#height = height;
    const current = this.#current();
    const data = current.data;
    const rows = this.#rows();
    const filtering = Boolean(current.spec.search && current.query.trim());
    const cursor = this.#cursor();
    const row = rows[cursor];
    // Nouns are regular plurals; exactly one drops the final s.
    const noun = (n: number, more = false) =>
      n === 1 && !more && current.spec.noun.endsWith('s') ? current.spec.noun.slice(0, -1) : current.spec.noun;
    // An empty list says so in its empty state, so no count of zero is shown beside it.
    const count = data?.rows?.length
      ? filtering
        ? ` · ${rows.length} of ${data.rows.length} ${current.spec.noun}`
        : data.total != null
          ? ` · ${data.total} ${noun(data.total)}`
          : ` · ${rows.length}${data.next ? '+' : ''} ${noun(rows.length, !!data.next)}`
      : '';
    const pages = current.page > 0 || data?.next ? ` · page ${current.page + 1}${data?.next ? ', more' : ''}` : '';
    const updated = current.loadedAt ? ` · updated ${formatAgo(current.loadedAt)}` : '';
    const loading = current.pending && data ? ' · refreshing…' : '';
    const tail = `${count}${pages}${loading}`;
    // The trail gives way first to the update time, then to shortening, so counts stay visible.
    const trail = this.#stack.map(level => clean(level.spec.crumb));
    const full = trail.join(' › ');
    const status =
      full.length + tail.length + updated.length <= width
        ? `${full}${tail}${updated}`
        : `${breadcrumbs(trail, width - tail.length)}${tail}`;
    const search = current.spec.search;
    const header = [
      fitLine(paint(status, { color: theme.muted }), width),
      fitLine(paint(this.note(), { color: theme.muted }), width),
      ...(search
        ? [
            fitLine(
              ` ${paint('search › ', { color: theme.accent })}${
                current.query
                  ? `${safeText(current.query)}${focused && !this.editor ? paint(' ', { inverse: true }) : ''}`
                  : paint(`type to filter ${search}`, { color: theme.muted })
              }`,
              width,
            ),
          ]
        : []),
    ];
    const notes = [
      ...(current.staleReason
        ? wrapLines(`● Stale: refresh failed — ${current.staleReason}`, width - 1)
            .slice(0, 2)
            .map(line => fitLine(paint(line, { color: theme.error }), width))
        : []),
      ...(data?.note && !this.banner ? wrapLines(paint(data.note, { color: theme.warning }), width) : []),
    ];
    const editor = this.editor
      ? [
          rule(width, theme.accent),
          ` ${paint(`${this.editor.label} › `, { color: theme.accent })}${this.editor.field.render(width - this.editor.label.length - 4, focused, theme)}`,
          rule(width, theme.accent),
          fitLine(
            paint(`${this.editor.help} · Enter ${this.editor.action ?? 'search'} · Esc cancel`, { color: theme.muted }),
            width,
          ),
        ]
      : [];
    const bodyHeight = Math.max(1, height - header.length - notes.length - 2 - editor.length);

    let body: string[];
    this.#listLayout = undefined;
    if (this.banner) body = stateView(theme, width, this.banner);
    else if (current.state && !(data?.rows?.length || data?.lines)) body = stateView(theme, width, current.state);
    else if (filtering && !rows.length)
      body = stateView(theme, width, {
        kind: 'empty',
        message: `No ${current.spec.noun} match “${safeText(current.query.trim())}”; Backspace or Esc widens the search.`,
      });
    else if (data?.lines) {
      const lines = data.lines(width);
      current.scroll = Math.min(current.scroll, Math.max(0, lines.length - bodyHeight));
      body = lines.slice(current.scroll, current.scroll + bodyHeight).map(line => fitLine(line, width));
    } else {
      const chart =
        this.#graphs && current.spec.panel && rows.length && bodyHeight >= 16
          ? current.spec.panel(rows, width, theme).slice(0, Math.floor(bodyHeight / 3))
          : [];
      const top = chart.length ? [...chart, ''] : [];
      const listHeight = bodyHeight - top.length;
      const gauge = current.spec.gauge;
      const widths = current.spec.widths ?? [24, 10, 19];
      const gaugeWidth = gauge ? gauge.width : 0;
      const listWidth = Math.max(
        28,
        Math.min(56 + (gauge ? gaugeWidth + 1 : 0), Math.floor(width * (gauge ? 0.55 : 0.45))),
      );
      const detailWidth = Math.max(1, width - listWidth - 3);
      const hasHeader = Boolean(current.spec.header);
      const start = listWindowStart(cursor, rows.length, listHeight, hasHeader);
      this.#listLayout = {
        top: header.length + notes.length + 1 + top.length + (hasHeader ? 1 : 0),
        start,
        count: Math.max(0, Math.min(Math.max(1, listHeight - (hasHeader ? 1 : 0)), rows.length - start)),
        listWidth,
      };
      body = top.map(line => fitLine(line, width));
      body.push(
        ...columns(
          [
            {
              lines: itemList(
                theme,
                rows,
                cursor,
                widths,
                listWidth,
                listHeight,
                current.spec.header && gauge ? [...current.spec.header, gauge.label] : current.spec.header,
                false,
                gaugeWidth,
              ),
              width: listWidth,
            },
            { lines: Array.from({ length: listHeight }, () => paint(' │ ', { color: theme.borderMuted })), width: 3 },
            { lines: this.#detail(row, detailWidth, listHeight), width: detailWidth },
          ],
          listHeight,
        ),
      );
    }

    const document = Boolean(data?.lines);
    const keys = (current.spec.keys ?? []).filter(item => this.#applies(item, row)).map(item => item.label);
    const hints = [
      document ? '↑↓ scroll' : '↑↓ select',
      !document && row?.open ? (row.openLabel ?? 'Enter open') : '',
      !document && row?.reveal && !row.open ? (this.#revealed === row.id ? 'Enter hide data' : 'Enter show data') : '',
      ...keys,
      !document && current.spec.panel && !search && rows.length ? (this.#graphs ? 'g hide graphs' : 'g graphs') : '',
      search ? (current.query ? 'Esc clear search' : 'type to search') : '',
      data?.next ? 'n next page' : '',
      current.page > 0 ? 'p previous page' : '',
      'PgUp/PgDn scroll',
      search && current.query ? '' : this.#revealed || this.#stack.length > 1 ? 'Esc back' : this.rootEscape,
    ]
      .filter(Boolean)
      .join(' · ');
    return block(
      [
        ...header,
        ...notes,
        '',
        ...block(body, bodyHeight),
        ...editor,
        fitLine(paint(hints, { color: theme.muted }), width),
      ],
      height,
    );
  }

  #detail(row: BrowseRow | undefined, width: number, height: number): string[] {
    const { theme } = this.env;
    if (!row) return [];
    const lines: string[] = row.hero ? [...row.hero(width), ''] : [];
    const labelWidth = Math.min(16, Math.max(0, ...row.details.map(([label]) => label.length)) + 1);
    for (const [label, value] of row.details) {
      wrapLines(value, Math.max(1, width - labelWidth)).forEach((part, index) => {
        lines.push(
          fitLine(
            paint(index === 0 ? label.padEnd(labelWidth) : ' '.repeat(labelWidth), { color: theme.muted }) +
              paint(part, { color: label === 'Error' ? theme.error : theme.text }),
            width,
          ),
        );
      });
    }
    if (row.more) lines.push('', ...row.more(width));
    if (row.reveal && this.#revealed === row.id) lines.push('', ...row.reveal(width));
    const current = this.#current();
    current.scroll = Math.min(current.scroll, Math.max(0, lines.length - height));
    return lines.slice(current.scroll, current.scroll + height).map(line => fitLine(line, width));
  }
}

/**
 * Fits the breadcrumb trail into `room` columns so the counts after it stay visible:
 * long segments are shortened first, then the oldest segments collapse into `…`.
 */
export function breadcrumbs(segments: string[], room: number): string {
  const short = (text: string, max: number) => (text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text);
  const join = (parts: string[]) => parts.join(' › ');
  if (join(segments).length <= room) return join(segments);
  let parts = segments.map((segment, index) =>
    index === segments.length - 1 ? short(segment, 32) : short(segment, 16),
  );
  while (join(parts).length > room && parts.length > (parts[1] === '…' ? 3 : 2)) {
    parts = [parts[0]!, '…', ...parts.slice(parts[1] === '…' ? 3 : 2)];
  }
  return join(parts);
}
