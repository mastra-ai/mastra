import { existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { constants } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import type { IPty } from '@lydell/node-pty';
import type { Terminal as XtermTerminalType } from '@xterm/headless';
import xterm from '@xterm/headless';

import type { ScenarioTerminalDriver, TerminalRunConfig } from './terminal-backend.js';

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

// Resolved once at load: scenarios run with the project fixture as cwd, so
// paths relative to where the runner was started must be made absolute first.
// Only parts written as paths are touched, so `node` stays a PATH lookup.
const binaryCommand = process.env.MC_E2E_BINARY?.trim()
  .split(/\s+/)
  .filter(Boolean)
  .map(part => (/[\\/]/.test(part) && existsSync(part) ? resolve(part) : part));

/** The command in `MC_E2E_BINARY`, split on whitespace: `dist-standalone/mastracode` or `node dist/cli.js`. */
export function resolveBinaryCommand(): string[] | undefined {
  return binaryCommand?.length ? binaryCommand : undefined;
}

/**
 * A build run from the workspace is not a global install, so the app would
 * report it as managed by another tool and skip its update prompt, depending on
 * which package manager started the runner. Presents the build as an `npm
 * install -g` instead: an npm prefix whose global root links the package that
 * owns the command.
 */
function npmGlobalInstallEnv(command: string[], homeDir: string): Record<string, string> {
  for (const part of command) {
    if (!isAbsolute(part)) continue;
    for (let dir = dirname(part); dir !== dirname(dir); dir = dirname(dir)) {
      const manifest = join(dir, 'package.json');
      if (!existsSync(manifest) || JSON.parse(readFileSync(manifest, 'utf8')).name !== 'mastracode') continue;
      const prefix = join(homeDir, '.mc-e2e-npm-prefix');
      const globalRoot = join(prefix, 'lib', 'node_modules');
      if (!existsSync(globalRoot)) {
        mkdirSync(globalRoot, { recursive: true });
        symlinkSync(dir, join(globalRoot, 'mastracode'));
      }
      return { npm_config_user_agent: 'npm', npm_config_prefix: prefix };
    }
  }
  return {};
}

const FRAME_BEGIN = '\x1b[?2026h';
const FRAME_END = '\x1b[?2026l';

/**
 * Holds back output that a PTY read cut in half: a frame the app is still
 * drawing (it brackets each one as a synchronized update), or a trailing
 * escape sequence. A scenario then only ever reads whole frames off the screen,
 * as it does in-process, and the sequences this terminal answers or counts are
 * always seen whole. macOS hands a frame over in 1 KB reads, so a half-drawn
 * menu row would otherwise look like the highlight had moved.
 */
export function splitIncompleteTail(data: string): [complete: string, tail: string] {
  const frameStart = data.lastIndexOf(FRAME_BEGIN);
  if (frameStart !== -1 && !data.includes(FRAME_END, frameStart)) {
    return [data.slice(0, frameStart), data.slice(frameStart)];
  }
  const start = data.lastIndexOf('\x1b');
  if (start === -1) return [data, ''];
  const tail = data.slice(start);
  const isComplete =
    tail.startsWith('\x1b]') || tail.startsWith('\x1bP')
      ? /\x07|\x1b\\/.test(tail)
      : tail.startsWith('\x1b[')
        ? /^\x1b\[[0-9:;<=>?]*[ -/]*[@-~]/.test(tail)
        : tail.length > 1;
  return isComplete ? [data, ''] : [data.slice(0, start), tail];
}

/**
 * A real executable running in a PTY, rendered by `@xterm/headless`. It answers
 * the same terminal queries as the in-process `EmulatedTerminal`, so a scenario
 * sees the same terminal whichever backend runs it.
 */
export class BinaryTerminal implements ScenarioTerminalDriver {
  private readonly xterm: XtermTerminalType;
  private readonly pty: IPty;
  private readonly exited: Promise<void>;
  private inputQueue = Promise.resolve();
  private outputQueue = Promise.resolve();
  private pendingOutput = '';
  private hasExited = false;
  private readonly sentSignals = new Set<number>();
  private unexpectedExit: string | undefined;
  private backgroundColor = '#000000';
  private colorSchemeNotifications = false;
  private focusReporting = false;
  private readonly sendsColorSchemeReports: boolean;

  readonly clipboardWrites: string[] = [];
  scrollbackClears = 0;

  /**
   * Starts `command` in a PTY. The native PTY binding is loaded here rather
   * than at import, so the in-process runner works on machines without it.
   */
  static async start(
    command: string[],
    runConfig: TerminalRunConfig,
    options: { sendsColorSchemeReports?: boolean } = {},
  ): Promise<BinaryTerminal> {
    const { spawn } = await import('@lydell/node-pty');
    return new BinaryTerminal(spawn, command, runConfig, options);
  }

  private constructor(
    spawn: typeof import('@lydell/node-pty').spawn,
    command: string[],
    runConfig: TerminalRunConfig,
    { sendsColorSchemeReports = true }: { sendsColorSchemeReports?: boolean },
  ) {
    this.sendsColorSchemeReports = sendsColorSchemeReports;
    this.xterm = new xterm.Terminal({
      cols: runConfig.columns,
      rows: runConfig.rows,
      disableStdin: true,
      allowProposedApi: true,
    });

    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({ ...process.env, ...runConfig.env })) {
      if (typeof value === 'string') env[key] = value;
    }
    if (env.HOME) Object.assign(env, npmGlobalInstallEnv(command, env.HOME));
    const [file, ...args] = command;
    this.pty = spawn(file!, args, {
      name: 'xterm-256color',
      cols: runConfig.columns,
      rows: runConfig.rows,
      cwd: runConfig.cwd,
      env,
    });
    this.pty.onData(data => this.handleOutput(data));
    this.exited = new Promise(resolve => {
      this.pty.onExit(({ exitCode, signal }) => {
        this.hasExited = true;
        // Whatever was held back is all there will be.
        if (this.pendingOutput) this.writeToXterm(this.pendingOutput);
        this.pendingOutput = '';
        if (exitCode !== 0 || signal) {
          const exit = `process exited with code ${exitCode}${signal ? ` (signal ${signal})` : ''}`;
          this.writeToXterm(`\r\n[mc-e2e] ${exit}\r\n`);
          // The app exits 0 when asked to stop, so any other exit is a crash,
          // even if the scenario had already seen everything it waited for.
          // Only dying from a signal this runner sent is a normal teardown.
          if (exitCode !== 0 || !this.sentSignals.has(signal ?? 0)) this.unexpectedExit = exit;
        }
        resolve();
      });
    });
  }

  private writeToXterm(data: string): void {
    this.outputQueue = this.outputQueue
      .then(() => new Promise<void>(resolve => this.xterm.write(data, resolve)))
      .catch(() => undefined);
  }

  private kill(signal: 'SIGTERM' | 'SIGKILL'): void {
    this.sentSignals.add(constants.signals[signal]);
    this.pty.kill(signal);
  }

  private reply(data: string): void {
    if (!this.hasExited) this.pty.write(data);
  }

  private handleOutput(chunk: string): void {
    const [data, tail] = splitIncompleteTail(this.pendingOutput + chunk);
    this.pendingOutput = tail;
    if (!data) return;

    this.writeToXterm(data);
    this.scrollbackClears += data.split('\x1b[3J').length - 1;
    for (const match of data.matchAll(/\x1b\]52;c;([^\x07]*)\x07/g)) {
      this.clipboardWrites.push(Buffer.from(match[1]!, 'base64').toString('utf8'));
    }
    if (data.includes('\x1b[?2031h')) this.colorSchemeNotifications = true;
    if (data.includes('\x1b[?2031l')) this.colorSchemeNotifications = false;
    if (data.includes('\x1b[?1004h')) this.focusReporting = true;
    if (data.includes('\x1b[?1004l')) this.focusReporting = false;
    // The kitty keyboard query is left unanswered on purpose: scenarios send
    // legacy key encodings (Alt+Z as ESC z), which the app only accepts when
    // the kitty protocol is off, as it is for an in-process run.
    if (data.includes('\x1b[c')) this.reply('\x1b[?62;22c');
    if (data.includes('\x1b]11;?')) {
      const [r, g, b] = [1, 3, 5].map(index => this.backgroundColor.slice(index, index + 2).repeat(2));
      this.reply(`\x1b]11;rgb:${r}/${g}/${b}\x1b\\`);
    }
    if (data.includes('\x1b[6n')) {
      this.outputQueue = this.outputQueue
        .then(() => {
          const buffer = this.xterm.buffer.active;
          this.reply(`\x1b[${buffer.cursorY + 1};${buffer.cursorX + 1}R`);
        })
        .catch(() => undefined);
    }
  }

  get columns(): number {
    return this.xterm.cols;
  }

  get rows(): number {
    return this.xterm.rows;
  }

  scrollViewport(lines: number): void {
    this.xterm.scrollLines(lines);
  }

  mouseTracking(): string {
    return this.xterm.modes.mouseTrackingMode;
  }

  findOnScreen(text: string): { row: number; col: number } | undefined {
    const rows = this.serialize().view.split('\n');
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const col = rows[index]!.indexOf(text);
      if (col >= 0) return { row: index + 1, col: col + 1 };
    }
    return undefined;
  }

  setColorScheme(scheme: 'light' | 'dark', backgroundColor: string): void {
    this.backgroundColor = backgroundColor;
    if (this.sendsColorSchemeReports && this.colorSchemeNotifications) {
      this.sendInput(`\x1b[?997;${scheme === 'light' ? 2 : 1}n`);
    }
  }

  focus(): void {
    if (this.focusReporting) this.sendInput('\x1b[I');
  }

  sendInput(data: string): void {
    this.inputQueue = this.inputQueue
      .then(async () => {
        this.reply(data);
        await sleep(25);
      })
      .catch(() => undefined);
  }

  async flushInput(): Promise<void> {
    await this.inputQueue;
    await this.outputQueue;
  }

  resize(columns: number, rows: number): void {
    this.xterm.resize(columns, rows);
    if (!this.hasExited) this.pty.resize(columns, rows);
  }

  serialize(): { view: string } {
    const lines: string[] = [];
    const buffer = this.xterm.buffer.active;
    for (let index = 0; index < this.xterm.rows; index += 1) {
      lines.push(buffer.getLine(buffer.viewportY + index)?.translateToString(true) ?? '');
    }
    return { view: lines.join('\n') };
  }

  serializeHistory(): { output: string } {
    const lines: string[] = [];
    const buffer = this.xterm.buffer.active;
    for (let index = 0; index < buffer.length; index += 1) {
      lines.push(buffer.getLine(index)?.translateToString(true) ?? '');
    }
    return { output: lines.join('\n') };
  }

  /**
   * Ask the app to shut down as a closing terminal would, and force it if it
   * does not. Idempotent. Throws if the app died on its own or exited with a
   * failing status, so a crash cannot pass as a clean run.
   */
  async stop(): Promise<void> {
    if (!this.hasExited) {
      this.kill('SIGTERM');
      await Promise.race([this.exited, sleep(10_000)]);
      if (!this.hasExited) {
        this.kill('SIGKILL');
        await this.exited;
      }
    }
    await this.outputQueue;
    if (this.unexpectedExit) {
      const exit = this.unexpectedExit;
      this.unexpectedExit = undefined;
      throw new Error(`The app crashed: ${exit}.\n\n${this.serializeHistory().output.trimEnd()}`);
    }
  }
}
