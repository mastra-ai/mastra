import { columnChart, meter, sparkline } from '../components/charts.js';
import type { Segment } from '../components/charts.js';
import { stateView } from '../components/chrome.js';
import { isKey } from '../components/keys.js';
import { Screen } from '../components/screen.js';
import type { Env } from '../components/screen.js';
import { block, fitLine, paint } from '../components/style.js';
import { describeError, safeText } from '../conversation.js';
import { STEP_TIMEOUT_SECONDS } from '../editor/exec.js';
import type { TerminalMouseEvent } from '../mastracode/sgr.js';
import type { Theme } from '../theme.js';
import { EditorView } from './editor.js';
import type { EditorSource } from './editor.js';
import { healthColor, healthGlyph } from './infrastructure-charts.js';
import { formatBytes, formatUptime, readStats, STATS_HISTORY, StatsHistory } from './sandbox-stats.js';
import { ShellView } from './shell.js';

/** How a sandbox is reached: its commands, its SSH connection and the Neovim it installs. */
export type SandboxReach = Pick<EditorSource, 'exec' | 'connect' | 'nvim' | 'nvimConfig'>;

/** What the list already knows about the sandbox. */
export interface SandboxSummary {
  id: string;
  status: string;
  provider?: string;
}

type Mode = 'stats' | 'editor' | 'terminal';

/** A terminal-backed view the workspace forwards mouse reports to. */
export interface TerminalSurface {
  mouse(event: TerminalMouseEvent, row: number, col: number): boolean;
}

/**
 * One sandbox: its vitals read from inside it every couple of seconds and charted, with Neovim
 * (Ctrl+O) and a login shell (Ctrl+T) a key away. Both keep running when Ctrl+\ comes back here.
 */
export class SandboxView extends Screen {
  /** How long the stats wait between reads. */
  static pollInterval = 2000;

  #mode: Mode = 'stats';
  #visible = false;
  #history = new StatsHistory();
  #error?: string;
  /** Bumped to read again: by the poll timer and `r`. */
  #tick = 0;
  #cwd?: Promise<string>;
  #editor?: EditorView;
  #shell?: ShellView;

  constructor(
    env: Env,
    readonly sandbox: SandboxSummary,
    private readonly reach: SandboxReach,
  ) {
    super(env);
    this.changed();
  }

  /** Stats are read only while this page is on screen. */
  set visible(visible: boolean) {
    if (visible === this.#visible) return;
    this.#visible = visible;
    this.changed();
  }

  /** Neovim or the shell is on screen: every key but the way back and quit goes to it. */
  get capturesKeys(): boolean {
    return this.#mode !== 'stats';
  }

  get mode(): Mode {
    return this.#mode;
  }

  /** The terminal on screen, for mouse reports. */
  get terminal(): TerminalSurface | undefined {
    return this.#mode === 'editor' ? this.#editor : this.#mode === 'terminal' ? this.#shell : undefined;
  }

  /** Back to the stats from Neovim or the shell, leaving them running. */
  release() {
    this.#mode = 'stats';
    this.changed();
  }

  /** See `EditorView.settleUnsaved`. */
  settleUnsaved(): Promise<void> | undefined {
    return this.#editor?.settleUnsaved();
  }

  protected override effects(): void {
    const reading = this.#visible && this.#mode === 'stats';
    this.effect('stats', [reading, this.#tick, this.refreshes], () => {
      if (!reading) return;
      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      void readStats(this.reach.exec(this.sandbox.id))
        .then(
          sample => {
            if (cancelled) return;
            this.#history.add(sample);
            this.#error = undefined;
          },
          (error: unknown) => {
            if (cancelled) return;
            this.#error = describeError(error);
          },
        )
        .finally(() => {
          if (cancelled) return;
          this.env.invalidate();
          timer = setTimeout(() => {
            this.#tick++;
            this.changed();
          }, SandboxView.pollInterval);
        });
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    });
  }

  /** Where Neovim and the shell start: where agents work, or the sandbox user's home. */
  #workspace(): Promise<{ sandboxId: string; cwd: string }> {
    const known = this.#history.latest?.dir;
    this.#cwd ??= known
      ? Promise.resolve(known)
      : this.reach
          .exec(this.sandbox.id)(`cd /workspace 2>/dev/null && pwd || printf %s "$HOME"`, {
            timeoutSeconds: STEP_TIMEOUT_SECONDS,
          })
          .then(result => {
            if (result.exitCode !== 0)
              throw new Error(`Couldn't reach sandbox ${this.sandbox.id}: ${result.stderr.trim()}`);
            return result.stdout.trim();
          });
    // A failed lookup is tried again next time.
    this.#cwd.catch(() => (this.#cwd = undefined));
    return this.#cwd.then(cwd => ({ sandboxId: this.sandbox.id, cwd }));
  }

  #open(mode: 'editor' | 'terminal') {
    this.#mode = mode;
    if (mode === 'editor') {
      this.#editor ??= new EditorView(this.env, {
        ...this.reach,
        label: 'sandbox',
        dirtyKey: `sandbox:${this.sandbox.id}`,
        workspace: () => this.#workspace(),
      });
      this.#editor.open();
    } else {
      this.#shell ??= new ShellView(this.env, { connect: this.reach.connect, workspace: () => this.#workspace() });
      this.#shell.open();
    }
    this.changed();
  }

  handleKey(data: string): boolean {
    if (this.#mode === 'editor') return this.#editor!.handleKey(data);
    if (this.#mode === 'terminal') return this.#shell!.handleKey(data);
    if (isKey(data, 'ctrl+o')) this.#open('editor');
    else if (isKey(data, 'ctrl+t')) this.#open('terminal');
    else if (data === 'r') {
      this.#tick++;
      this.changed();
    } else
      return isKey(data, 'escape') || isKey(data, 'tab') || /^[0-9]$/.test(data) ? false : /^[\x20-\x7e]$/.test(data);
    return true;
  }

  render(width: number, height: number, focused: boolean): string[] {
    if (this.#mode === 'editor') return this.#editor!.render(width, height, focused);
    if (this.#mode === 'terminal') return this.#shell!.render(width, height, focused);
    const { theme } = this.env;
    const sample = this.#history.latest;
    const status = this.sandbox.status;
    const title = [
      paint(this.sandbox.id, { bold: true }),
      paint(`${healthGlyph(status)} ${status}`, { color: healthColor(status, theme) }),
      ...(this.sandbox.provider ? [paint(safeText(this.sandbox.provider), { color: theme.muted })] : []),
      ...(sample?.uptime !== undefined ? [paint(`up ${formatUptime(sample.uptime)}`, { color: theme.muted })] : []),
      ...(sample?.dir ? [paint(safeText(sample.dir), { color: theme.muted })] : []),
    ].join(paint(' · ', { color: theme.muted }));
    const keys = [
      `Ctrl+O Neovim${this.#editor?.isOpen ? ' (running)' : ''}`,
      `Ctrl+T terminal${this.#shell?.isOpen ? ' (running)' : ''}`,
      'r read now',
      'Esc sandboxes',
    ].join(' · ');
    const head = [fitLine(title, width), fitLine(paint(keys, { color: theme.muted }), width), ''];
    if (!sample) {
      const state = this.#error
        ? { kind: 'error' as const, message: `Couldn't read the sandbox's stats: ${this.#error}` }
        : { kind: 'loading' as const, message: "Reading the sandbox's stats…" };
      return block([...head, ...stateView(theme, width, state)], height);
    }
    const stale = this.#error
      ? [fitLine(paint(`Stale: the last read failed: ${safeText(this.#error)}`, { color: theme.warning }), width)]
      : [];
    const chartHeight = height >= 26 ? 3 : height >= 18 ? 2 : 1;
    const chartWidth = Math.max(8, Math.min(STATS_HISTORY, width - 2));
    const label = (text: string) => paint(text.padEnd(10), { bold: true });
    const body: string[] = [...stale];

    const cpu = this.#history.cpu.at(-1);
    const cores = sample.cpus ? `${sample.cpus} ${sample.cpus === 1 ? 'core' : 'cores'}` : '';
    const load = sample.load ? `load ${sample.load.map(value => value.toFixed(2)).join(' ')}` : '';
    body.push(
      fitLine(
        `${label('CPU')}${cpu === null || cpu === undefined ? paint('measuring…', { color: theme.muted }) : paint(percent(cpu), { color: usageColor(cpu, theme) })}  ${paint([cores, load].filter(Boolean).join(' · '), { color: theme.muted })}`,
        width,
      ),
      ...chart(this.#history.cpu, chartWidth, chartHeight, theme),
    );

    if (sample.memory) {
      const used = sample.memory.total - sample.memory.available;
      const share = used / sample.memory.total;
      body.push(
        fitLine(
          `${label('Memory')}${paint(percent(share), { color: usageColor(share, theme) })}  ${paint(`${formatBytes(used)} of ${formatBytes(sample.memory.total)}`, { color: theme.muted })}`,
          width,
        ),
        ...chart(this.#history.memory, chartWidth, chartHeight, theme),
      );
    }

    if (sample.disk) {
      const share = sample.disk.used / sample.disk.total;
      const bar = Math.max(8, Math.min(30, width - 40));
      body.push(
        fitLine(
          `${label('Disk')}${meter(share, bar, usageColor(share, theme), theme.borderMuted)} ${paint(percent(share), { color: usageColor(share, theme) })}  ${paint(`${formatBytes(sample.disk.used)} of ${formatBytes(sample.disk.total)} on ${safeText(sample.disk.mount)}`, { color: theme.muted })}`,
          width,
        ),
      );
    }

    const rx = this.#history.rx.at(-1);
    const tx = this.#history.tx.at(-1);
    if (sample.net) {
      const rate = (value: number | null | undefined) =>
        value === null || value === undefined ? '—' : `${formatBytes(value)}/s`;
      const lineWidth = Math.max(4, Math.min(24, Math.floor((width - 40) / 2)));
      body.push(
        fitLine(
          `${label('Network')}↓ ${rate(rx).padEnd(11)} ${paint(sparkline(this.#history.rx.slice(-lineWidth)), { color: theme.accent })}   ↑ ${rate(tx).padEnd(11)} ${paint(sparkline(this.#history.tx.slice(-lineWidth)), { color: theme.secondary })}`,
          width,
        ),
      );
    }

    if (sample.processes !== undefined) {
      body.push('', fitLine(`${label('Processes')}${sample.processes}`, width));
      for (const process of sample.top)
        body.push(
          fitLine(
            `  ${paint(`${process.cpu.toFixed(1)}%`.padStart(7), { color: theme.muted })}  ${paint(formatBytes(process.rss).padStart(9), { color: theme.muted })}  ${safeText(process.name)}`,
            width,
          ),
        );
    }
    return block([...head, ...body], height);
  }

  override dispose(): void {
    this.#editor?.dispose();
    this.#shell?.dispose();
    super.dispose();
  }
}

const percent = (share: number) => `${Math.round(share * 100)}%`;

function usageColor(share: number, theme: Theme): string {
  if (share >= 0.9) return theme.error;
  if (share >= 0.7) return theme.warning;
  return theme.success;
}

/** One column per sample on a 0–100% scale, newest on the right, the rest of the width a faint baseline. */
function chart(values: (number | null)[], width: number, height: number, theme: Theme): string[] {
  const shown = values.slice(-width);
  const buckets: Segment[][] = [
    ...Array.from({ length: width - shown.length }, () => []),
    ...shown.map(value => (value === null ? [] : [{ value, color: usageColor(value, theme) }])),
  ];
  return columnChart(buckets, height, theme.borderMuted, 1).map(line => ` ${line}`);
}
