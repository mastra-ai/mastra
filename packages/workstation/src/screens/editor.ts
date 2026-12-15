import { visibleWidth } from '@earendil-works/pi-tui';
import type { CodingExec } from '../coding/run-bridge.js';
import { stateView } from '../components/chrome.js';
import type { ViewState } from '../components/chrome.js';
import { isKey } from '../components/keys.js';
import { Screen } from '../components/screen.js';
import type { Env } from '../components/screen.js';
import { fitLine, fitStart, paint } from '../components/style.js';
import { describeError, safeText } from '../conversation.js';
import { EditorSession } from '../editor/editor-session.js';
import type { EditorConnect } from '../editor/editor-session.js';
import { terminalInput } from '../editor/keys.js';
import type { TerminalMouseEvent } from '../mastracode/sgr.js';

/** Where the editor runs: the project's coding sandbox. */
export interface EditorSource {
  /** The coding sandbox and where to start in it, creating it when needed; undefined when the project can't have one. */
  workspace(onStep: (step: string) => void): Promise<{ sandboxId: string; cwd: string } | undefined>;
  /** The directory the latest coding run worked in, if there was one. */
  runDirectory(): string | undefined;
  exec(sandboxId: string): CodingExec;
  connect: EditorConnect;
  nvimVersion?: string;
}

type EditorState =
  | { kind: 'closed' }
  | { kind: 'opening'; step: string; abort: AbortController }
  | { kind: 'open'; session: EditorSession; unsubscribe: () => void }
  | { kind: 'ended'; state: ViewState };

const MOUSE_BUTTONS: Record<string, number> = { wheelUp: 64, wheelDown: 65, wheelLeft: 66, wheelRight: 67 };

/**
 * Neovim in the project's coding sandbox, shown in the content pane. While it has focus every key
 * goes to Neovim; the workspace keeps only the key that returns to the thread and the global quit.
 */
export class EditorView extends Screen {
  #state: EditorState = { kind: 'closed' };
  #notice = '';
  #size = { cols: 80, rows: 24 };
  /** A diff asked for while the editor was still opening. */
  #pendingDiff = false;

  constructor(
    env: Env,
    private readonly source: EditorSource,
  ) {
    super(env);
  }

  /** Whether Neovim is running in the pane. */
  get isOpen(): boolean {
    return this.#state.kind === 'open';
  }

  /** Starts Neovim unless it's running or starting. */
  open(): void {
    if (this.#state.kind === 'open' || this.#state.kind === 'opening') return;
    const abort = new AbortController();
    this.#state = { kind: 'opening', step: 'Preparing the coding sandbox…', abort };
    this.#notice = '';
    this.changed();
    const step = (text: string) => {
      if (this.#state.kind === 'opening' && this.#state.abort === abort) {
        this.#state.step = text;
        this.changed();
      }
    };
    void this.#open(abort, step).catch((error: unknown) => {
      if (abort.signal.aborted) return;
      this.#pendingDiff = false;
      this.#state = { kind: 'ended', state: { kind: 'error', message: describeError(error) } };
      this.changed();
    });
  }

  async #open(abort: AbortController, step: (text: string) => void) {
    const workspace = await this.source.workspace(step);
    if (abort.signal.aborted) return;
    if (!workspace) {
      this.#state = {
        kind: 'ended',
        state: { kind: 'setup', message: 'This project has no environment to create a coding sandbox in.' },
      };
      this.changed();
      return;
    }
    const session = await EditorSession.open({
      sandboxId: workspace.sandboxId,
      cwd: workspace.cwd,
      exec: this.source.exec(workspace.sandboxId),
      connect: this.source.connect,
      cols: this.#size.cols,
      rows: this.#size.rows,
      ...(this.source.nvimVersion ? { nvimVersion: this.source.nvimVersion } : {}),
      onStep: step,
      signal: abort.signal,
    });
    if (abort.signal.aborted) {
      session.dispose();
      return;
    }
    const unsubscribe = session.pane.onChange(() => this.env.invalidate());
    this.#state = { kind: 'open', session, unsubscribe };
    void session.pane.exited.then(exit => {
      if (this.#state.kind !== 'open' || this.#state.session !== session) return;
      unsubscribe();
      const failure = session.failure;
      this.#state = {
        kind: 'ended',
        state:
          exit.exitCode === 0 && !failure
            ? { kind: 'empty', message: 'Neovim exited. Enter starts it again.' }
            : {
                kind: 'error',
                message: `${failure ?? `The editor's connection ended (exit ${exit.exitCode}).`} Enter reconnects.`,
              },
      };
      session.dispose();
      this.changed();
    });
    this.changed();
    if (this.#pendingDiff) {
      this.#pendingDiff = false;
      void this.diff();
    }
  }

  /** Opens a diff of what the latest coding run changed, starting Neovim first if needed. */
  async diff(): Promise<void> {
    const dir = this.source.runDirectory();
    if (!dir) {
      this.#notice = 'No coding run yet; a diff shows what a run changed.';
      this.changed();
      return;
    }
    if (this.#state.kind !== 'open') {
      this.#pendingDiff = true;
      this.open();
      return;
    }
    const { session } = this.#state;
    this.#notice = 'Opening the diff…';
    this.changed();
    try {
      const result = await session.diff(dir);
      this.#notice =
        result.status === 'clean'
          ? `Nothing changed in ${dir} since HEAD.`
          : result.status === 'unavailable'
            ? result.message
            : result.shown < result.files
              ? `Diffing ${result.shown} of ${result.files} changed files, one tab each.`
              : `Diffing ${result.files} changed ${result.files === 1 ? 'file' : 'files'}, one tab each.`;
    } catch (error) {
      this.#notice = `Couldn't open the diff: ${describeError(error)}`;
    }
    this.changed();
  }

  render(width: number, height: number, focused: boolean): string[] {
    const { theme } = this.env;
    const state = this.#state;
    const notice = this.#notice ? ` · ${safeText(this.#notice)}` : '';
    let where = 'Neovim · coding sandbox';
    if (state.kind === 'open') {
      // A long working directory keeps its end, which names the repository.
      where = `Neovim · ${state.session.sandboxId} · `;
      where += fitStart(state.session.cwd, Math.max(12, width - visibleWidth(where) - visibleWidth(notice)));
    }
    const status = fitLine(
      paint(where, { color: theme.muted }) + (notice ? paint(notice, { color: theme.secondary }) : ''),
      width,
    );
    const rows = Math.max(1, height - 1);
    this.#size = { cols: Math.max(1, width), rows };
    if (state.kind === 'open') return [status, ...state.session.pane.render(width, rows, focused)];
    const body =
      state.kind === 'opening'
        ? stateView(theme, width, { kind: 'loading', message: state.step })
        : state.kind === 'ended'
          ? stateView(theme, width, state.state)
          : stateView(theme, width, { kind: 'empty', message: 'Enter starts Neovim in the coding sandbox.' });
    return [status, ...body].slice(0, height);
  }

  handleKey(data: string): boolean {
    const state = this.#state;
    if (state.kind === 'open') {
      const input = terminalInput(data, state.session.pane.inputModes);
      if (input) state.session.pane.write(input);
      return true;
    }
    if ((state.kind === 'ended' || state.kind === 'closed') && isKey(data, 'enter')) this.open();
    return true;
  }

  /** Forwards a mouse report over the pane, when Neovim asked for them. Rows count from the status line. */
  mouse(event: TerminalMouseEvent, row: number, col: number): boolean {
    const state = this.#state;
    if (state.kind !== 'open' || row < 1 || state.session.pane.mouseTracking === 'none') return false;
    const button = MOUSE_BUTTONS[event.kind] ?? event.button;
    if (button === undefined || event.kind === 'move') return false;
    const code =
      button + (event.kind === 'drag' ? 32 : 0) + (event.shift ? 4 : 0) + (event.alt ? 8 : 0) + (event.ctrl ? 16 : 0);
    state.session.pane.write(`\x1b[<${code};${col + 1};${row}${event.kind === 'release' ? 'm' : 'M'}`);
    return true;
  }

  override dispose(): void {
    const state = this.#state;
    if (state.kind === 'opening') state.abort.abort();
    if (state.kind === 'open') {
      state.unsubscribe();
      state.session.dispose();
    }
    this.#state = { kind: 'closed' };
    super.dispose();
  }
}
