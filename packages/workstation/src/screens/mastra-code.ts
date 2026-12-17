import { visibleWidth } from '@earendil-works/pi-tui';
import type { MastraProject } from '@mastra/platform';
import { stateView } from '../components/chrome.js';
import type { ViewState } from '../components/chrome.js';
import { isKey } from '../components/keys.js';
import { Screen } from '../components/screen.js';
import type { Env } from '../components/screen.js';
import { fitLine, fitStart, paint } from '../components/style.js';
import { describeError, safeText } from '../conversation.js';
import { terminalInput } from '../editor/keys.js';
import { forwardMouse, loadPty, TerminalPane } from '../editor/terminal-pane.js';
import type { PtySpawn } from '../editor/terminal-pane.js';
import { MASTRA_CODE_ENV } from '../mastra-code/env.js';
import type { TerminalMouseEvent } from '../mastracode/sgr.js';

/** How the Mastra Code section starts Mastra Code and reaches Gateway inference. */
export interface MastraCodeOptions {
  /**
   * The command that runs Mastra Code for the Workstation: a process that calls `runMastraCode` (the
   * `mastra workstation` launcher re-runs itself). The project, the person and the Gateway reach it in
   * its environment. Without one, the section says Mastra Code can't start.
   */
  launch?: { command: string; args?: string[] };
  /** Gateway base URL. Defaults to `MASTRA_GATEWAY_URL`, then the Gateway's public host. */
  gatewayUrl?: string;
  /** A Gateway key to use instead of the one the Workstation creates. Defaults to `MASTRA_GATEWAY_API_KEY`. */
  gatewayApiKey?: string;
  /**
   * The Gateway model Mastra Code starts on, as `provider/model` (defaults to `openai/gpt-5-mini`).
   * `MASTRACODE_MODEL_ID` in the environment wins, and `/models` switches it in Mastra Code.
   */
  model?: string;
  /**
   * Where the Workstation keeps the Gateway key it creates for itself. Read before creating one and
   * written right after, keyed by project so one store serves every project. Without a store a
   * created key lives for the session.
   */
  keyStore?: {
    load(projectId: string): Promise<string | undefined> | string | undefined;
    save(projectId: string, key: { keyId: string; apiKey: string }): Promise<void> | void;
  };
  /** Starts the process under a PTY; node-pty's `spawn` unless replaced. */
  spawn?: PtySpawn;
}

/** Who Mastra Code works for, and where. */
export interface MastraCodeContext {
  projectId: string;
  resourceId: string;
  organizationId?: () => string | undefined;
}

const DEFAULT_GATEWAY_URL = 'https://gateway-api.mastra.ai';
const DEFAULT_MODEL = 'openai/gpt-5-mini';
/** The longest a prompt waits for Mastra Code to start reading keys before it is pasted anyway. */
const PASTE_WAIT_MS = 10_000;

type State =
  | { kind: 'idle' }
  | { kind: 'starting'; step: string }
  | { kind: 'open'; pane: TerminalPane; unsubscribe: () => void }
  | { kind: 'ended'; state: ViewState };

/**
 * Mastra Code, the person's own, running on this machine in the content pane. Its inference goes to
 * the project's Mastra Gateway, and it has the project's Platform tools besides its own. While it has
 * focus every key goes to it; the workspace keeps only Ctrl+\, which hands focus back, and quit.
 */
export class MastraCodeView extends Screen {
  #state: State = { kind: 'idle' };
  #size = { cols: 80, rows: 24 };
  #notice = '';
  /** The Gateway key Mastra Code runs on: configured, loaded from the key store, or created here. */
  #key?: string;
  /** Prompts waiting for Mastra Code to start reading keys. */
  #queued: string[] = [];

  constructor(
    env: Env,
    private readonly project: MastraProject,
    private readonly context: MastraCodeContext,
    private readonly options: MastraCodeOptions = {},
  ) {
    super(env);
  }

  /** Whether Mastra Code is running in the pane. */
  get isOpen(): boolean {
    return this.#state.kind === 'open';
  }

  /** Whether Enter would start Mastra Code: it ended, or never started, and the launcher says how. */
  get startable(): boolean {
    return this.#state.kind === 'ended' && !!this.options.launch;
  }

  /** Starts Mastra Code unless it's running or starting. */
  open(): void {
    if (this.#state.kind === 'open' || this.#state.kind === 'starting') return;
    const launch = this.options.launch;
    if (!launch) {
      this.#state = {
        kind: 'ended',
        state: {
          kind: 'setup',
          message: "This launcher doesn't say how to start Mastra Code; mastra workstation does.",
        },
      };
      this.changed();
      return;
    }
    this.#state = { kind: 'starting', step: 'Starting Mastra Code…' };
    this.#notice = '';
    this.changed();
    void this.#open(launch).catch((error: unknown) => {
      this.#state = { kind: 'ended', state: { kind: 'error', message: `${describeError(error)} Enter tries again.` } };
      this.changed();
    });
  }

  async #open(launch: NonNullable<MastraCodeOptions['launch']>) {
    const spawn = this.options.spawn ?? (await loadPty());
    const key = await this.#resolveKey();
    if (this.#state.kind !== 'starting') return;
    const gatewayUrl = (this.options.gatewayUrl ?? process.env.MASTRA_GATEWAY_URL ?? DEFAULT_GATEWAY_URL).replace(
      /\/+$/,
      '',
    );
    const organizationId = this.context.organizationId?.();
    const pane = new TerminalPane({
      spawn,
      file: launch.command,
      args: launch.args ?? [],
      cwd: process.cwd(),
      cols: this.#size.cols,
      rows: this.#size.rows,
      env: {
        [MASTRA_CODE_ENV.marker]: '1',
        [MASTRA_CODE_ENV.projectId]: this.context.projectId,
        [MASTRA_CODE_ENV.resourceId]: this.context.resourceId,
        ...(organizationId ? { [MASTRA_CODE_ENV.organizationId]: organizationId } : {}),
        MASTRA_GATEWAY_URL: gatewayUrl,
        MASTRA_GATEWAY_API_KEY: key,
        MASTRACODE_MODEL_ID: process.env.MASTRACODE_MODEL_ID || `mastra/${this.options.model ?? DEFAULT_MODEL}`,
        // This Mastra Code is the Workstation's own; updating it means updating the Workstation.
        MASTRACODE_DISABLE_UPDATE_CHECK: '1',
      },
    });
    const unsubscribe = pane.onChange(() => this.env.invalidate());
    this.#state = { kind: 'open', pane, unsubscribe };
    void pane.exited.then(exit => {
      if (this.#state.kind !== 'open' || this.#state.pane !== pane) return;
      unsubscribe();
      pane.dispose();
      this.#state = {
        kind: 'ended',
        state:
          exit.exitCode === 0
            ? { kind: 'empty', message: 'Mastra Code exited. Enter starts it again.' }
            : { kind: 'error', message: `Mastra Code stopped (exit ${exit.exitCode}). Enter starts it again.` },
      };
      this.changed();
    });
    this.changed();
    if (this.#queued.length) void this.#pasteQueued(pane);
  }

  /**
   * The key Mastra Code runs on: a configured one when given, otherwise the one this Workstation
   * created for the project, creating it the first time Mastra Code starts.
   */
  async #resolveKey(): Promise<string> {
    const configured = this.options.gatewayApiKey ?? process.env.MASTRA_GATEWAY_API_KEY;
    if (configured) return configured;
    if (this.#key) return this.#key;
    const stored = await this.options.keyStore?.load(this.context.projectId);
    if (stored) return (this.#key = stored);
    this.#step('Creating a Gateway key for this workstation…');
    try {
      const created = await this.project.gateway.createKey({
        label: 'Mastra Workstation',
        spendLimit: { limitUsd: '25', reset: { every: 1, unit: 'month' } },
      });
      await this.options.keyStore?.save(this.context.projectId, { keyId: created.keyId, apiKey: created.apiKey });
      this.#notice = 'Created the "Mastra Workstation" Gateway key ($25/month limit, editable on the Gateway page).';
      return (this.#key = created.apiKey);
    } catch (error) {
      throw new Error(
        `No Gateway key is configured and creating one failed: ${describeError(error)} Set MASTRA_GATEWAY_API_KEY to use a key of your own.`,
      );
    }
  }

  #step(step: string) {
    if (this.#state.kind !== 'starting') return;
    this.#state.step = step;
    this.changed();
  }

  /**
   * Puts `prompt` in Mastra Code's prompt for the person to send (or edit first), starting Mastra Code
   * if it isn't running. It's pasted, so it never sends itself.
   */
  prefill(prompt: string, notice: string): void {
    // Names in the prompt come from telemetry: one line, no terminal control sequences.
    this.#queued.push(safeText(prompt).replace(/\s+/g, ' ').trim());
    this.#notice = notice;
    const state = this.#state;
    if (state.kind === 'open') void this.#pasteQueued(state.pane);
    else this.open();
    this.changed();
  }

  /** Pastes the queued prompts once Mastra Code reads keys (it turns the Kitty protocol on when it does). */
  async #pasteQueued(pane: TerminalPane) {
    const deadline = Date.now() + PASTE_WAIT_MS;
    while (pane.keyboardFlags === 0 && !pane.exit && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 50));
    if (this.#state.kind !== 'open' || this.#state.pane !== pane) return;
    for (const prompt of this.#queued.splice(0))
      pane.write(terminalInput(`\x1b[200~${prompt}\x1b[201~`, pane.inputModes));
  }

  render(width: number, height: number, focused: boolean): string[] {
    const { theme } = this.env;
    const state = this.#state;
    if (state.kind === 'idle') this.open();
    const notice = this.#notice ? ` · ${safeText(this.#notice)}` : '';
    const label = 'This machine';
    let where = label;
    const room = width - visibleWidth(`${where}${notice} · `);
    if (room >= 16) where += ` · ${fitStart(process.cwd(), room)}`;
    const status = fitLine(
      paint(label, { color: theme.accent, bold: true }) +
        paint(where.slice(label.length), { color: theme.muted }) +
        (notice ? paint(notice, { color: theme.secondary }) : ''),
      width,
    );
    const rows = Math.max(1, height - 1);
    this.#size = { cols: Math.max(1, width), rows };
    if (state.kind === 'open') return [status, ...state.pane.render(width, rows, focused)];
    const body =
      state.kind === 'starting'
        ? stateView(theme, width, { kind: 'loading', message: state.step })
        : state.kind === 'ended'
          ? stateView(theme, width, state.state)
          : [];
    return [status, ...body].slice(0, height);
  }

  handleKey(data: string): boolean {
    const state = this.#state;
    if (state.kind === 'open') {
      const input = terminalInput(data, state.pane.inputModes);
      if (input) state.pane.write(input);
      return true;
    }
    if (state.kind === 'ended' && isKey(data, 'enter')) {
      this.#state = { kind: 'idle' };
      this.open();
      return true;
    }
    // Not running: Escape, Tab and the section digits stay the Workstation's.
    return false;
  }

  /** Forwards a mouse report over the pane, when Mastra Code asked for them. Rows count from the status line. */
  mouse(event: TerminalMouseEvent, row: number, col: number): boolean {
    const state = this.#state;
    return state.kind === 'open' && forwardMouse(state.pane, event, row - 1, col);
  }

  override dispose(): void {
    const state = this.#state;
    if (state.kind === 'open') {
      state.unsubscribe();
      state.pane.dispose();
    }
    this.#state = { kind: 'ended', state: { kind: 'empty', message: 'Mastra Code was closed.' } };
    super.dispose();
  }
}
