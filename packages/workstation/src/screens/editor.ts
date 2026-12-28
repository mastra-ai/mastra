import { visibleWidth } from '@earendil-works/pi-tui';
import { stateView } from '../components/chrome.js';
import type { ViewState } from '../components/chrome.js';
import { isKey } from '../components/keys.js';
import { Screen } from '../components/screen.js';
import type { Env } from '../components/screen.js';
import { fitLine, fitStart, paint } from '../components/style.js';
import { describeError, safeText } from '../conversation.js';
import { checkNvimRelease, EditorSession } from '../editor/editor-session.js';
import type { EditorAsk, EditorConnect, NvimRelease } from '../editor/editor-session.js';
import type { SandboxExec } from '../editor/exec.js';
import { terminalInput } from '../editor/keys.js';
import { forwardMouse, loadPty } from '../editor/terminal-pane.js';
import type { TerminalMouseEvent } from '../mastracode/sgr.js';

/** Where the editor runs: the project's sandbox, or an agent's sandbox for one thread. */
export interface EditorSource {
  /** The sandbox and where to start in it, creating it when needed; undefined when there's none to open. */
  workspace(onStep: (step: string) => void): Promise<{ sandboxId: string; cwd: string } | undefined>;
  /** Whose sandbox it is, on the status line. Defaults to "sandbox". */
  label?: string;
  /** Said when `workspace` finds no sandbox. */
  missing?: string;
  /** Where unsaved buffers are reported, so two editors don't overwrite each other's. Defaults to "editor". */
  dirtyKey?: string;
  exec(sandboxId: string): SandboxExec;
  connect: EditorConnect;
  nvim?: NvimRelease;
  /** A Neovim config directory on this machine, run in place of the Workstation's profile. */
  nvimConfig?: string;
  /** The user asked the agent about lines in the editor (Space a). */
  ask?: (ask: EditorAsk) => void;
}

type EditorState =
  | { kind: 'closed' }
  | { kind: 'opening'; step: string; abort: AbortController }
  | { kind: 'open'; session: EditorSession; unsubscribe: () => void }
  | { kind: 'ended'; state: ViewState };

/** How long the screen must be still before Neovim is asked whether a buffer has unsaved changes. */
const MODIFIED_CHECK_MS = 400;
/** The longest quit waits on that answer before going by the last one. */
const MODIFIED_SETTLE_MS = 2_000;

/**
 * Neovim in the project's sandbox, shown in the content pane. While it has focus every key
 * goes to Neovim; the workspace keeps only the key that returns to the thread and the global quit.
 */
export class EditorView extends Screen {
  #state: EditorState = { kind: 'closed' };
  #notice = '';
  #size = { cols: 80, rows: 24 };
  /** A diff asked for while the editor was still opening. */
  #pendingDiff = false;
  #modifiedTimer?: ReturnType<typeof setTimeout>;
  #checkingModified?: Promise<void>;
  /** A fresh check queued behind a stale one by settleUnsaved, until it is done. */
  #settling: Promise<void> | undefined;
  /** How many of Neovim's buffers have unsaved changes, as of the last check. */
  #modified = 0;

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
    this.#state = { kind: 'opening', step: 'Preparing the sandbox…', abort };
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
    // Without the PTY binding there's nothing to show Neovim in, so find out before making a sandbox.
    const spawn = await loadPty();
    // A malformed pin fails here, before it costs a sandbox.
    if (this.source.nvim) checkNvimRelease(this.source.nvim);
    if (abort.signal.aborted) return;
    const workspace = await this.source.workspace(step);
    if (abort.signal.aborted) return;
    if (!workspace) {
      this.#state = {
        kind: 'ended',
        state: {
          kind: 'setup',
          message: this.source.missing ?? 'This project has no environment to create a sandbox in.',
        },
      };
      this.changed();
      return;
    }
    const session = await EditorSession.open({
      sandboxId: workspace.sandboxId,
      cwd: workspace.cwd,
      exec: this.source.exec(workspace.sandboxId),
      connect: this.source.connect,
      spawn,
      cols: this.#size.cols,
      rows: this.#size.rows,
      ...(this.source.nvim ? { nvim: this.source.nvim } : {}),
      ...(this.source.nvimConfig ? { config: this.source.nvimConfig } : {}),
      theme: this.env.theme.name,
      onStep: step,
      signal: abort.signal,
    });
    if (abort.signal.aborted) {
      session.dispose();
      return;
    }
    const stopChanges = session.pane.onChange(() => {
      this.env.invalidate();
      this.#scheduleModifiedCheck(session);
    });
    const stopAsks = session.onAsk(ask => this.source.ask?.(ask));
    const unsubscribe = () => {
      stopChanges();
      stopAsks();
    };
    this.#state = { kind: 'open', session, unsubscribe };
    void session.pane.exited.then(exit => {
      if (this.#state.kind !== 'open' || this.#state.session !== session) return;
      unsubscribe();
      this.#markModified(0);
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

  /**
   * Neovim's unsaved buffers are unsaved input, so quitting or leaving the project asks first. Neovim is
   * asked once the screen settles after a change, since its output is what changes when a buffer does.
   */
  #scheduleModifiedCheck(session: EditorSession) {
    clearTimeout(this.#modifiedTimer);
    this.#modifiedTimer = setTimeout(() => {
      this.#modifiedTimer = undefined;
      void this.#checkModified(session);
    }, MODIFIED_CHECK_MS);
  }

  #checkModified(session: EditorSession): Promise<void> {
    if (this.#checkingModified) {
      this.#scheduleModifiedCheck(session);
      return this.#checkingModified;
    }
    const check = (async () => {
      try {
        const count = Number(
          await session.remote(
            "len(filter(getbufinfo({'bufmodified': 1}), {_, b -> getbufvar(b.bufnr, '&buftype') ==# ''}))",
          ),
        );
        if (this.#state.kind === 'open' && this.#state.session === session) this.#markModified(count || 0);
      } catch {
        // Neovim is gone or busy; the next change asks again, and an ended editor clears the mark.
      } finally {
        this.#checkingModified = undefined;
      }
    })();
    this.#checkingModified = check;
    return check;
  }

  /**
   * Brings the unsaved-buffer mark up to date before something that would discard the buffers, such
   * as quitting, when keys reached Neovim since it was last asked. Undefined when the mark is current.
   */
  settleUnsaved(): Promise<void> | undefined {
    const state = this.#state;
    if (state.kind !== 'open' || (!this.#modifiedTimer && !this.#checkingModified && !this.#settling)) return undefined;
    const keysSinceCheck = Boolean(this.#modifiedTimer);
    clearTimeout(this.#modifiedTimer);
    this.#modifiedTimer = undefined;
    const running = this.#checkingModified;
    // A check already under way asked Neovim before the latest keys; ask again once it's done, and
    // hand that later check to anyone else settling meanwhile.
    if (running && keysSinceCheck) {
      const settling = running.then(() => this.#checkModified(state.session));
      this.#settling = settling;
      void settling.finally(() => {
        if (this.#settling === settling) this.#settling = undefined;
      });
    }
    const check = this.#settling ?? running ?? this.#checkModified(state.session);
    return Promise.race([check, new Promise<void>(resolve => setTimeout(resolve, MODIFIED_SETTLE_MS))]);
  }

  #markModified(count: number) {
    if (count !== this.#modified) {
      this.#modified = count;
      this.changed();
    }
    this.env.dirty.set(
      this.source.dirtyKey ?? 'editor',
      count === 0 ? undefined : count === 1 ? 'an unsaved Neovim buffer' : `${count} unsaved Neovim buffers`,
    );
  }

  /**
   * Opens a diff of what changed in Neovim's working directory since `HEAD`, one tab per file,
   * starting Neovim first if needed.
   */
  async diff(): Promise<void> {
    if (this.#state.kind !== 'open') {
      this.#pendingDiff = true;
      this.open();
      return;
    }
    const { session } = this.#state;
    this.#notice = 'Opening the diff…';
    this.changed();
    try {
      const dir = (await session.remote('getcwd()')).trim() || session.cwd;
      const result = await session.diff(dir);
      this.#notice =
        result.status === 'clean'
          ? `Nothing changed since HEAD in ${dir}.`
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
    // The row keeps, in order: which sandbox, the notice, and the directory (its end, which names the
    // repository).
    const notice = this.#notice ? ` · ${safeText(this.#notice)}` : '';
    const unsaved = this.#modified ? ` · ${this.#modified} unsaved` : '';
    const label = this.source.label ? `${safeText(this.source.label)} · ` : '';
    let where =
      state.kind === 'open'
        ? `Neovim · ${label}${state.session.sandboxId}${unsaved}`
        : `Neovim · ${safeText(this.source.label ?? 'sandbox')}`;
    const room = width - visibleWidth(`${where}${notice} · `);
    if (state.kind === 'open' && room >= 16) where += ` · ${fitStart(state.session.cwd, room)}`;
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
          : stateView(theme, width, { kind: 'empty', message: 'Enter starts Neovim in the sandbox.' });
    return [status, ...body].slice(0, height);
  }

  handleKey(data: string): boolean {
    const state = this.#state;
    if (state.kind === 'open') {
      const input = terminalInput(data, state.session.pane.inputModes);
      if (input) {
        state.session.pane.write(input);
        this.#scheduleModifiedCheck(state.session);
      }
      return true;
    }
    if ((state.kind === 'ended' || state.kind === 'closed') && isKey(data, 'enter')) this.open();
    return true;
  }

  /** Forwards a mouse report over the pane, when Neovim asked for them. Rows count from the status line. */
  mouse(event: TerminalMouseEvent, row: number, col: number): boolean {
    const state = this.#state;
    if (state.kind !== 'open') return false;
    return forwardMouse(state.session.pane, event, row - 1, col);
  }

  override dispose(): void {
    clearTimeout(this.#modifiedTimer);
    this.#markModified(0);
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
