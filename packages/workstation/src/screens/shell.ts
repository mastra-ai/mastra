import { visibleWidth } from '@earendil-works/pi-tui';
import { stateView } from '../components/chrome.js';
import type { ViewState } from '../components/chrome.js';
import { isKey } from '../components/keys.js';
import { Screen } from '../components/screen.js';
import type { Env } from '../components/screen.js';
import { fitLine, fitStart, paint } from '../components/style.js';
import { describeError } from '../conversation.js';
import type { EditorConnect, EditorLaunch } from '../editor/editor-session.js';
import { shellQuote } from '../editor/exec.js';
import { terminalInput } from '../editor/keys.js';
import { forwardMouse, loadPty, TerminalPane } from '../editor/terminal-pane.js';
import type { TerminalMouseEvent } from '../mastracode/sgr.js';

/** Where the shell runs. */
export interface ShellSource {
  /** The sandbox and the directory to start in. */
  workspace(): Promise<{ sandboxId: string; cwd: string }>;
  connect: EditorConnect;
}

type ShellState =
  | { kind: 'closed' }
  | { kind: 'opening'; abort: AbortController }
  | { kind: 'open'; sandboxId: string; cwd: string; pane: TerminalPane; launch: EditorLaunch; unsubscribe: () => void }
  | { kind: 'ended'; state: ViewState };

/** The sandbox user's login shell, started in `cwd` (or their home when that's gone). */
export const shellCommand = (cwd: string) => `cd ${shellQuote(cwd)} 2>/dev/null || cd; exec "\${SHELL:-/bin/sh}" -l`;

/**
 * A login shell in a sandbox over the same SSH connection Neovim uses, shown in the content pane.
 * While it has focus every key goes to the shell; the workspace keeps only the way back and quit.
 */
export class ShellView extends Screen {
  #state: ShellState = { kind: 'closed' };
  #size = { cols: 80, rows: 24 };

  constructor(
    env: Env,
    private readonly source: ShellSource,
  ) {
    super(env);
  }

  get isOpen(): boolean {
    return this.#state.kind === 'open';
  }

  /** Starts the shell unless it's running or starting. */
  open(): void {
    if (this.#state.kind === 'open' || this.#state.kind === 'opening') return;
    const abort = new AbortController();
    this.#state = { kind: 'opening', abort };
    this.changed();
    void this.#open(abort).catch((error: unknown) => {
      if (abort.signal.aborted) return;
      this.#state = { kind: 'ended', state: { kind: 'error', message: describeError(error) } };
      this.changed();
    });
  }

  async #open(abort: AbortController) {
    const spawn = await loadPty();
    const { sandboxId, cwd } = await this.source.workspace();
    if (abort.signal.aborted) return;
    const launch = await this.source.connect({ sandboxId, command: shellCommand(cwd), signal: abort.signal });
    if (abort.signal.aborted) {
      launch.close();
      return;
    }
    let pane: TerminalPane;
    try {
      pane = new TerminalPane({
        spawn,
        file: launch.file,
        args: launch.args,
        cwd: launch.cwd,
        env: launch.env,
        cols: this.#size.cols,
        rows: this.#size.rows,
      });
    } catch (error) {
      launch.close();
      throw error;
    }
    const unsubscribe = pane.onChange(() => this.env.invalidate());
    this.#state = { kind: 'open', sandboxId, cwd, pane, launch, unsubscribe };
    void pane.exited.then(exit => {
      launch.close();
      if (this.#state.kind !== 'open' || this.#state.pane !== pane) return;
      unsubscribe();
      pane.dispose();
      this.#state = {
        kind: 'ended',
        state:
          exit.exitCode === 0 && !launch.failure
            ? { kind: 'empty', message: 'The shell exited. Enter starts another.' }
            : {
                kind: 'error',
                message: `${launch.failure ?? `The terminal's connection ended (exit ${exit.exitCode}).`} Enter reconnects.`,
              },
      };
      this.changed();
    });
    this.changed();
  }

  render(width: number, height: number, focused: boolean): string[] {
    const { theme } = this.env;
    const state = this.#state;
    let where = state.kind === 'open' ? `Terminal · ${state.sandboxId}` : 'Terminal';
    const room = width - visibleWidth(`${where} · `);
    if (state.kind === 'open' && room >= 16) where += ` · ${fitStart(state.cwd, room)}`;
    const status = fitLine(paint(where, { color: theme.muted }), width);
    const rows = Math.max(1, height - 1);
    this.#size = { cols: Math.max(1, width), rows };
    if (state.kind === 'open') return [status, ...state.pane.render(width, rows, focused)];
    const body =
      state.kind === 'opening'
        ? stateView(theme, width, { kind: 'loading', message: 'Connecting over SSH…' })
        : state.kind === 'ended'
          ? stateView(theme, width, state.state)
          : stateView(theme, width, { kind: 'empty', message: 'Enter starts a shell in the sandbox.' });
    return [status, ...body].slice(0, height);
  }

  handleKey(data: string): boolean {
    const state = this.#state;
    if (state.kind === 'open') {
      const input = terminalInput(data, state.pane.inputModes);
      if (input) state.pane.write(input);
      return true;
    }
    if ((state.kind === 'ended' || state.kind === 'closed') && isKey(data, 'enter')) this.open();
    return true;
  }

  /** Forwards a mouse report over the pane, when the program asked for them. Rows count from the status line. */
  mouse(event: TerminalMouseEvent, row: number, col: number): boolean {
    const state = this.#state;
    if (state.kind !== 'open') return false;
    return forwardMouse(state.pane, event, row - 1, col);
  }

  override dispose(): void {
    const state = this.#state;
    if (state.kind === 'opening') state.abort.abort();
    if (state.kind === 'open') {
      state.unsubscribe();
      state.pane.dispose();
      state.launch.close();
    }
    this.#state = { kind: 'closed' };
    super.dispose();
  }
}
