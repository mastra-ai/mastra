import { visibleWidth } from '@earendil-works/pi-tui';
import wrapAnsi from 'wrap-ansi';
import { colorFor, stackedBar } from '../components/charts.js';
import { isKey } from '../components/keys.js';
import { block, columns, fitLine, fitStart, paint, withBackground } from '../components/style.js';
import { formatAgo } from '../format.js';
import type { Theme } from '../theme.js';
import type { ChangedFile, DiffLine, DiskChanges } from './disk.js';
import { highlight } from './highlight.js';

/** What the follow view shows: the sandbox's changes, or that the thread has no sandbox yet. */
export type FollowState = DiskChanges | { status: 'no-sandbox' };

const glyphs: Record<ChangedFile['status'], string> = { added: '■', modified: '▪', deleted: '✕' };
const verbs: Record<ChangedFile['status'], string> = { added: 'new', modified: 'changed', deleted: 'deleted' };

const basename = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path;
const ago = (at: number | undefined) => (at === undefined ? '' : formatAgo(new Date(at).toISOString()));

/**
 * Follows what an agent changes on its sandbox's disk in one thread: every file that differs from the
 * last commit, newest first, the selected one drawn as a highlighted diff at its real line numbers.
 * While live it stays on the file written last.
 */
export class FollowView {
  /** Undefined until the first read lands. */
  #state?: FollowState;
  /** The selected file; undefined follows the newest. */
  #path?: string;
  /** Lines scrolled into the diff; undefined places the first change near the top. */
  #scroll?: number;
  /** The file the diff was last drawn for, so scrolling starts over on another one. */
  #drawn?: string;
  #viewport = 1;
  #maxScroll = 0;

  update(state: FollowState) {
    this.#state = state;
    // A file that no longer differs (committed, or put back) drops out: follow the newest again.
    if (this.#path && !this.#files().some(file => file.path === this.#path)) this.#path = undefined;
  }

  /** Whether it is following the newest file. */
  get live(): boolean {
    return this.#path === undefined;
  }

  #files(): ChangedFile[] {
    return this.#state?.status === 'changed' ? this.#state.files : [];
  }

  #index(): number {
    const files = this.#files();
    return this.#path
      ? Math.max(
          0,
          files.findIndex(file => file.path === this.#path),
        )
      : 0;
  }

  /** Files are newest first, so the newest (index 0) is live. */
  #select(index: number) {
    const files = this.#files();
    const clamped = Math.max(0, Math.min(files.length - 1, index));
    this.#path = clamped <= 0 ? undefined : files[clamped]?.path;
    this.#scroll = undefined;
  }

  handleKey(data: string): boolean {
    const files = this.#files();
    if (isKey(data, 'left')) this.#select(this.#index() + 1);
    else if (isKey(data, 'right')) this.#select(this.#index() - 1);
    else if (isKey(data, 'home')) this.#select(files.length - 1);
    else if (isKey(data, 'end')) this.#select(0);
    else if (isKey(data, 'up') || isKey(data, 'down') || isKey(data, 'pageUp') || isKey(data, 'pageDown')) {
      const step = isKey(data, 'up')
        ? -1
        : isKey(data, 'down')
          ? 1
          : isKey(data, 'pageUp')
            ? -this.#viewport
            : this.#viewport;
      this.#scroll = Math.max(0, Math.min(this.#maxScroll, (this.#scroll ?? 0) + step));
    } else return false;
    return true;
  }

  render(width: number, height: number, theme: Theme, agent: string): string[] {
    const state = this.#state;
    const files = this.#files();
    if (!state || state.status !== 'changed' || !files.length) return this.#empty(width, height, theme, agent);
    const index = this.#index();
    const file = files[index]!;
    const head = [...this.#header(width, theme, agent, files, index, state.more), ''];
    const bodyHeight = Math.max(1, height - head.length);
    const side = width >= 80 ? Math.min(40, Math.floor(width * 0.3)) : 0;
    const pane = width - side - (side ? 2 : 0);
    const body = this.#file(file, pane, bodyHeight, theme);
    if (!side) return block([...head, ...body], height);
    return block(
      [
        ...head,
        ...columns(
          [
            { lines: this.#fileList(files, file.path, side, theme), width: side },
            { lines: [], width: 2 },
            { lines: body, width: pane },
          ],
          bodyHeight,
        ),
      ],
      height,
    );
  }

  #empty(width: number, height: number, theme: Theme, agent: string): string[] {
    const room = Math.max(10, width - 3);
    const say = (text: string, color: string, lead = '   ') =>
      wrapAnsi(text, room, { hard: true })
        .split('\n')
        .map((line, index) => `${index ? '   ' : lead}${paint(line, { color })}`);
    const mark = (glyph: string, color: string) => ` ${paint(glyph, { color })} `;
    const later = `Files ${agent} changes show up here as they're written, diffed against the last commit.`;
    const state = this.#state;
    const lines = !state
      ? say(`Reading ${agent}'s sandbox…`, theme.muted)
      : state.status === 'no-sandbox'
        ? [
            ...say(
              `${agent} hasn't run a command in this thread yet, so there's no sandbox to follow.`,
              theme.text,
              mark('○', theme.secondary),
            ),
            ...say(later, theme.muted),
          ]
        : state.status === 'unavailable'
          ? say(state.message, theme.error, mark('!', theme.error))
          : [
              ...say(`No changes in ${state.dir} since the last commit.`, theme.text, mark('○', theme.secondary)),
              ...say(later, theme.muted),
            ];
    return block(['', ...lines], height);
  }

  /** The badge and who is followed; the totals on the right, or under them when the pane is narrow. */
  #header(width: number, theme: Theme, agent: string, files: ChangedFile[], index: number, more: number): string[] {
    const badge = this.live
      ? paint(' ◉ LIVE ', { color: theme.accent, inverse: true, bold: true })
      : paint(` ${index + 1} of ${files.length} `, { color: theme.secondary, inverse: true, bold: true });
    const left = `${badge} ${paint(`following ${agent}`, { color: theme.text, bold: true })}`;
    const added = files.reduce((sum, file) => sum + file.added, 0);
    const removed = files.reduce((sum, file) => sum + file.removed, 0);
    const count = files.length + more;
    const right = [
      paint(`${count} file${count === 1 ? '' : 's'} changed`, { color: theme.muted }),
      `${paint(`+${added}`, { color: theme.success, bold: true })} ${paint(`−${removed}`, { color: theme.error, bold: true })}`,
    ].join(paint(' · ', { color: theme.muted }));
    const gap = width - visibleWidth(left) - visibleWidth(right);
    return gap >= 2 ? [left + ' '.repeat(gap) + right] : [fitLine(left, width), fitLine(right, width)];
  }

  #fileList(files: ChangedFile[], current: string, width: number, theme: Theme): string[] {
    const most = Math.max(1, ...files.map(file => file.added + file.removed));
    const barWidth = 6;
    const lines = [paint('since the last commit', { color: theme.muted, bold: true })];
    for (const file of files) {
      const selected = file.path === current;
      const color = file.status === 'deleted' ? theme.error : colorFor(file.path, theme.palette);
      const counts = file.binary
        ? paint('binary', { color: theme.muted })
        : `${paint(`+${file.added}`, { color: theme.success })} ${paint(`−${file.removed}`, { color: theme.error })}`;
      const bar = stackedBar(
        [
          { value: file.added, color: theme.success },
          { value: file.removed, color: theme.error },
        ],
        Math.max(1, Math.round((barWidth * (file.added + file.removed)) / most)),
      );
      const name = fitStart(basename(file.path), Math.max(4, width - visibleWidth(counts) - barWidth - 6));
      const left = `${paint(selected ? '▸' : ' ', { color: theme.accent })}${paint('●', { color })} ${paint(name, { color: selected ? theme.text : theme.secondary, bold: selected })}`;
      const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(counts) - barWidth - 1);
      lines.push(fitLine(`${left}${' '.repeat(gap)}${counts} ${bar}`, width));
    }
    return lines;
  }

  #file(file: ChangedFile, width: number, height: number, theme: Theme): string[] {
    const color = file.status === 'deleted' ? theme.error : colorFor(file.path, theme.palette);
    const when = ago(file.modifiedAt);
    const facts = [
      file.binary
        ? ''
        : `${paint(`+${file.added}`, { color: theme.success })} ${paint(`−${file.removed}`, { color: theme.error })}`,
      when && paint(`written ${when}`, { color: theme.muted }),
    ]
      .filter(Boolean)
      .join(paint(' · ', { color: theme.muted }));
    const title = `${paint(glyphs[file.status], { color })} ${paint(verbs[file.status], { color: theme.muted })} `;
    const path = fitStart(file.path, Math.max(8, width - visibleWidth(title) - visibleWidth(facts) - 3));
    const head = [
      fitLine(`${title}${paint(path, { color: theme.text, bold: true })}  ${facts}`, width),
      paint('─'.repeat(Math.max(0, width)), { color: theme.borderMuted }),
    ];
    const note = (text: string) => paint(`  ${text}`, { color: theme.muted });
    const code = file.binary
      ? [note('A binary file; there are no lines to show.')]
      : [...this.#code(file, width, theme), ...(file.truncated ? [note('The diff goes on; this is its start.')] : [])];
    if (this.#drawn !== file.path) {
      this.#drawn = file.path;
      this.#scroll = undefined;
    }
    const viewport = Math.max(1, height - head.length);
    this.#viewport = viewport;
    this.#maxScroll = Math.max(0, code.length - viewport);
    const focus = Math.max(0, file.lines.findIndex(line => line.kind === 'add' || line.kind === 'remove') - 2);
    const scroll = Math.min(this.#maxScroll, this.#scroll ?? focus);
    const below = code.length - scroll - viewport;
    const visible = code.slice(scroll, scroll + viewport);
    if (below > 0 && visible.length)
      visible[visible.length - 1] = note(`⋯ ${below} more line${below === 1 ? '' : 's'} · ↑↓ scroll`);
    return [...head, ...visible];
  }

  #code(file: ChangedFile, width: number, theme: Theme): string[] {
    const gutter = Math.max(3, String(Math.max(0, ...file.lines.map(line => line.line ?? 0))).length);
    return file.lines.map(line => this.#row(line, file.path, gutter, width, theme));
  }

  #row(line: DiffLine, path: string, gutter: number, width: number, theme: Theme): string {
    if (line.kind === 'gap') return paint(`${' '.repeat(gutter)} ⋯ ${line.text}`, { color: theme.muted });
    const number = paint(line.line ? String(line.line).padStart(gutter) : ' '.repeat(gutter), {
      color: line.kind === 'context' ? theme.muted : line.kind === 'add' ? theme.success : theme.error,
    });
    const mark =
      line.kind === 'add'
        ? paint('+', { color: theme.success, bold: true })
        : line.kind === 'remove'
          ? paint('−', { color: theme.error, bold: true })
          : paint('│', { color: theme.borderMuted });
    const row = `${number} ${mark} ${highlight(line.text, path, theme)}`;
    if (line.kind === 'add') return withBackground(row, theme.added, width);
    if (line.kind === 'remove') return withBackground(row, theme.removed, width);
    return fitLine(row, width);
  }
}
