import { wrapTextWithAnsi } from '@earendil-works/pi-tui';
import type { MastraProject, WorkstationAssistant, WorkstationAssistantAction } from '@mastra/platform';
import { CodingHost } from '../coding/host.js';
import type { CodingRunRecord } from '../coding/host.js';
import type { CodingEvent } from '../coding/run-bridge.js';
import { isKey } from '../components/keys.js';
import { Screen } from '../components/screen.js';
import type { Env } from '../components/screen.js';
import { block, fitLine } from '../components/style.js';
import { TextArea } from '../components/text-area.js';
import { describeError, safeText, toolOutput } from '../conversation.js';
import type { Entry } from '../conversation.js';
import type { EditorConnect, NvimRelease } from '../editor/editor-session.js';
import {
  approvalPrompt,
  assistantMessage,
  errorCard,
  PROMPT_ROWS,
  promptPanel,
  statusLine,
  toolExecution,
  userMessage,
  workingRow,
} from '../mastracode/messages.js';
import { CHAT_INDENT_STR, theme } from '../mastracode/theme.js';

/** How the assistant reaches Gateway inference; unset fields fall back to the SDK's environment defaults. */
export interface AssistantGatewayOptions {
  gatewayUrl?: string;
  gatewayApiKey?: string;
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
  /**
   * Coding runs: the `mastracode` version a new coding sandbox installs (default `latest`), how
   * often runs are read, and where each project's coding sandbox id is kept so later sessions
   * reconnect to it (without a store, each session creates its own).
   */
  coding?: {
    runnerVersion?: string;
    pollMs?: number;
    sandboxStore?: {
      load(projectId: string): Promise<string | undefined> | string | undefined;
      save(projectId: string, sandboxId: string): Promise<void> | void;
    };
    /**
     * The editor (Neovim in the coding sandbox, over SSH): the directory holding the install's SSH key
     * and the host keys it has seen (the `mastra workstation` launcher uses `~/.mastra/workstation-ssh`;
     * without one, a per-user directory under the system temp directory), the Neovim release a
     * sandbox without one installs (with each archive's SHA-256; the download must match), and a
     * replacement for the SSH transport.
     */
    editor?: { sshDir?: string; nvim?: NvimRelease; connect?: EditorConnect };
  };
}

const maxEntryCharacters = 20_000;
const maxLines = 2_000;

const INTRO =
  'Ask about agents, traces, infrastructure, knowledge, memory or connections.\n' +
  'Coding tasks run Mastra Code in a sandbox; it asks before each edit and command.';

/** Marks a notice that reports setup finishing, shown in the success color. */
const READY = '✓ ';

/** Who Operator works for and where, for its welcome. */
export interface AssistantWelcome {
  userName?: string;
  organization: () => string | undefined;
  project: () => string;
}

/** The welcome's first line: the person by name when known, and the organization and project Operator works in. */
export function welcomeLine(welcome: AssistantWelcome): string {
  const organization = welcome.organization();
  const where = `${organization ? `${organization} › ` : ''}${welcome.project()}`;
  const hello = welcome.userName ? `Hi ${welcome.userName}. ` : '';
  return `${hello}Operator works in ${where}.`;
}

/** How Operator's fleet tools reach the person's threads with managed agents. */
export interface AssistantFleet {
  /** The person's resource id, the one their conversations with agents are kept under. */
  resourceId: string;
  /** Shows one of those conversations. */
  onOpenThread: (agentId: string, threadId: string) => void;
}

/** An approval waiting for y/n: Operator's own, or one a coding run asked for. */
interface PendingApproval {
  action: WorkstationAssistantAction;
  resolve: (approved: boolean) => void;
  /** The coding run that asked; Operator's own approvals have none. */
  runId?: string;
}

/**
 * Operator: a local agent whose inference runs on the project's Mastra Gateway and whose tools are
 * this SDK, plus coding tasks run by Mastra Code in the project's coding sandbox. Every change it,
 * or a coding run, wants to make renders an approval card first; y lets it proceed, n declines
 * without writing anything. Approvals queue and are answered oldest first.
 */
export class Assistant extends Screen {
  #entries: Entry[] = [];
  /** The conversation so far, resent to the model each turn (the assistant keeps no hosted thread). */
  #messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  #assistant?: WorkstationAssistant;
  /** The resolved Gateway key: configured, loaded from the key store, or created by this Workstation. */
  #key?: string;
  #setup?: string;
  #approvals: PendingApproval[] = [];
  #coding?: CodingHost;
  /** The coding run's live transcript entries: its text so far and its tool rows. */
  #codingView?: {
    runId: string;
    startedAt: number;
    text?: Entry;
    /** Whether the run streamed any text; one that didn't still shows its final answer. */
    streamed: boolean;
    tools: Map<string, Entry>;
    /** Tools the run asked about, so a declined one (which never starts) still shows its name. */
    asked: Map<string, { name: string; args: unknown }>;
  };
  #running = false;
  #runStartedAt?: number;
  #abort?: AbortController;
  #notice = '';
  #scroll = 0;
  #viewport = 1;
  #maxScroll = 0;
  #ids = 0;
  /** The thread the latest delegation went to; Ctrl+O opens it. */
  #delegated?: { agentId: string; threadId: string };
  readonly #field: TextArea;
  /** The draft a prefilled prompt took the place of; it comes back once that prompt is sent. */
  #setAside?: string;
  /** The last prompt put in the field from outside, while it's still unsent and unedited. */
  #prefilled?: string;

  constructor(
    env: Env,
    private readonly project: MastraProject,
    private readonly projectId: string,
    private readonly gateway: AssistantGatewayOptions = {},
    private readonly fleet?: AssistantFleet,
    private readonly welcome?: AssistantWelcome,
  ) {
    super(env);
    this.#field = new TextArea({
      placeholder: 'Ask Operator… (y/n answers an approval)',
      onChange: value => env.dirty.set('assistant', value ? 'an assistant prompt' : undefined),
      onSubmit: value => this.#submit(value),
    });
  }

  override dispose(): void {
    this.#declinePending(() => true);
    this.#abort?.abort();
    // A stop that can't be confirmed is reported where the app's quit waits for it.
    void this.stopCoding().catch(() => {});
    super.dispose();
  }

  #codingSession() {
    const { sandboxStore, runnerVersion, pollMs } = this.gateway.coding ?? {};
    const { projectId } = this;
    return {
      ...(runnerVersion ? { runnerVersion } : {}),
      ...(pollMs ? { pollMs } : {}),
      ...(sandboxStore
        ? {
            sandboxStore: {
              load: () => sandboxStore.load(projectId),
              save: (sandboxId: string) => sandboxStore.save(projectId, sandboxId),
            },
          }
        : {}),
    };
  }

  /**
   * The project's coding host, shared by Operator's coding runs and the editor. Runs read the Gateway
   * only when they start, which needs Operator; the editor only needs the sandbox.
   */
  /** This session's coding runs, newest first; none before the first coding task. */
  get codingRuns(): readonly CodingRunRecord[] {
    return this.#coding?.runs ?? [];
  }

  codingHost(): CodingHost {
    this.#coding ??= new CodingHost({
      project: this.project,
      gateway: () => ({
        url: this.#assistant!.gatewayUrl,
        apiKey: this.#key!,
        model: this.#assistant!.modelId,
      }),
      onEvent: (run, event) => this.#onCoding(run, event),
      onSetup: step => {
        this.#notice = step ?? '';
        this.changed();
      },
      session: this.#codingSession(),
    });
    return this.#coding;
  }

  /** Stops the coding run, if any: a run left behind would wait on approvals nobody can answer. */
  async stopCoding(): Promise<void> {
    await this.#coding?.dispose();
  }

  /** Stops following the coding run without stopping it, for closing the app. */
  detachCoding(): void {
    this.#coding?.detach();
  }

  /** A pending approval never outlives the screen or a stopped turn: unanswered means declined. */
  #declinePending(which: (pending: PendingApproval) => boolean = pending => !pending.runId) {
    const declined = this.#approvals.filter(which);
    this.#approvals = this.#approvals.filter(pending => !which(pending));
    for (const pending of declined) pending.resolve(false);
  }

  #ask(pending: PendingApproval) {
    this.#approvals.push(pending);
    this.changed();
  }

  #ensure(): WorkstationAssistant | undefined {
    if (this.#assistant) return this.#assistant;
    try {
      const coding = this.codingHost();
      this.#assistant = this.project.getAssistant({
        confirm: action => new Promise<boolean>(resolve => this.#ask({ action, resolve })),
        ...this.gateway,
        gatewayApiKey: this.#key,
        coding,
        ...(this.fleet ? { resourceId: this.fleet.resourceId } : {}),
      });
      this.#setup = undefined;
      return this.#assistant;
    } catch (error) {
      this.#setup = describeError(error);
      this.changed();
      return undefined;
    }
  }

  /**
   * The key the assistant runs on: a configured one when given, otherwise the one this Workstation
   * created for itself, creating it on the first question. Creation is a mutation, so it never
   * happens just because the app opened, and a failure becomes the setup state instead of a retry.
   */
  async #resolveKey(): Promise<boolean> {
    const configured = this.gateway.gatewayApiKey ?? process.env.MASTRA_GATEWAY_API_KEY;
    if (configured) {
      this.#key = configured;
      return true;
    }
    if (this.#key) return true;
    try {
      const stored = await this.gateway.keyStore?.load(this.projectId);
      if (stored) {
        this.#key = stored;
        return true;
      }
      this.#notice = 'Creating a Gateway key for this workstation…';
      this.changed();
      const created = await this.project.gateway.createKey({
        label: 'Mastra Workstation',
        spendLimit: { limitUsd: '25', reset: { every: 1, unit: 'month' } },
      });
      await this.gateway.keyStore?.save(this.projectId, { keyId: created.keyId, apiKey: created.apiKey });
      this.#key = created.apiKey;
      this.#notice = `${READY}Operator is set up: created the "Mastra Workstation" Gateway key ($25/month limit, editable on the Gateway page).`;
      this.changed();
      return true;
    } catch (error) {
      this.#notice = '';
      this.#setup = `No Gateway key is configured and creating one failed: ${describeError(
        error,
      )} Set MASTRA_GATEWAY_API_KEY to use a key of your own.`;
      this.changed();
      return false;
    }
  }

  #push(entry: Entry): Entry {
    this.#entries.push(entry);
    return entry;
  }

  /**
   * Puts `prompt` in the field for the person to send (or edit first). A draft already there is set
   * aside rather than lost, and comes back after the prompt is sent.
   */
  prefill(prompt: string, notice: string): void {
    // An earlier prompt still unsent is replaced; only the person's own draft is kept, and only one is.
    const draft = this.#field.value;
    const own = draft.trim() !== '' && draft !== this.#prefilled;
    if (own && this.#setAside !== undefined) {
      this.#notice = 'Send or clear the prompt in the field first; a draft of yours is already set aside.';
      this.changed();
      return;
    }
    if (own) this.#setAside = draft;
    // Names in the prompt come from telemetry: one line, no terminal control sequences.
    const line = safeText(prompt).replace(/\s+/g, ' ').trim();
    this.#field.value = line;
    this.#prefilled = line;
    this.env.dirty.set('assistant', 'an assistant prompt');
    this.#notice = this.#setAside ? `${notice} Your draft comes back after it's sent.` : notice;
    this.changed();
  }

  #submit(value: string) {
    const text = value.trim();
    if (!text) return;
    if (this.#running) {
      this.#notice = 'Operator is still answering; Esc stops it.';
      this.changed();
      return;
    }
    const setAside = this.#setAside;
    this.#setAside = undefined;
    this.#prefilled = undefined;
    this.#field.value = setAside ?? '';
    this.env.dirty.set('assistant', setAside ? 'an assistant prompt' : undefined);
    this.#notice = '';
    this.#scroll = 0;
    void this.#run(text);
  }

  async #run(text: string) {
    // #running covers key resolution too: a second Enter while a key is being created must not create another.
    this.#running = true;
    this.#runStartedAt = Date.now();
    try {
      if (!(await this.#resolveKey())) return;
      const assistant = this.#ensure();
      if (!assistant) return;
      await this.#turn(assistant, text);
    } finally {
      this.#running = false;
      this.#runStartedAt = undefined;
      this.changed();
    }
  }

  async #turn(assistant: WorkstationAssistant, text: string) {
    this.#messages.push({ role: 'user', content: text });
    this.#push({ id: `user:${++this.#ids}`, role: 'user', text: safeText(text) });
    const abort = new AbortController();
    this.#abort = abort;
    this.changed();
    try {
      const history = this.#messages.map(message =>
        message.role === 'user'
          ? ({ role: 'user', content: message.content } as const)
          : ({ role: 'assistant', content: message.content } as const),
      );
      const stream = await assistant.agent.stream(history, { abortSignal: abort.signal });
      let live: Entry | undefined;
      let liveId: string | undefined;
      const tools = new Map<string, Entry>();
      for await (const chunk of stream.fullStream) {
        if (chunk.type === 'text-delta') {
          if (!live || chunk.payload.id !== liveId) {
            liveId = chunk.payload.id;
            live = this.#push({ id: `assistant:${++this.#ids}`, role: 'assistant', text: '' });
          }
          live.text = bound(live.text + safeText(chunk.payload.text));
        } else if (chunk.type === 'tool-call') {
          live = undefined;
          tools.set(
            chunk.payload.toolCallId,
            this.#push({
              id: `tool:${chunk.payload.toolCallId}`,
              role: 'tool',
              text: '',
              tool: { name: safeText(chunk.payload.toolName), args: chunk.payload.args, state: 'running' },
            }),
          );
        } else if (chunk.type === 'tool-result') {
          const entry = tools.get(chunk.payload.toolCallId);
          if (entry?.tool) {
            entry.tool.state = chunk.payload.isError ? 'error' : 'done';
            entry.tool.output = bound(toolOutput(chunk.payload.result));
          }
          const delegated = delegation(chunk.payload.result);
          if (delegated && this.fleet) {
            this.#delegated = delegated;
            this.#push({
              id: `note:${++this.#ids}`,
              role: 'note',
              text: `${delegated.agentName} has the task · Ctrl+O opens thread ${safeText(delegated.threadId)}`,
            });
          }
        } else if (chunk.type === 'error') {
          throw chunk.payload.error instanceof Error ? chunk.payload.error : new Error(String(chunk.payload.error));
        }
        this.changed();
      }
      const answer = await stream.text;
      if (answer) this.#messages.push({ role: 'assistant', content: answer });
    } catch (error) {
      if (abort.signal.aborted) this.#notice = 'Stopped. The model call was cancelled; finished changes stay made.';
      else this.#push({ id: `error:${++this.#ids}`, role: 'error', text: describeError(error) });
    } finally {
      this.#declinePending();
      this.#abort = undefined;
      this.changed();
    }
  }

  /** Renders a coding run as it goes: its text, its tool rows, and the approvals it asks for. */
  #onCoding(run: CodingRunRecord, event: CodingEvent) {
    let view = this.#codingView;
    if (event.type === 'started' || view?.runId !== run.runId) {
      view = this.#codingView = {
        runId: run.runId,
        startedAt: Date.now(),
        streamed: false,
        tools: new Map(),
        asked: new Map(),
      };
      this.#push({
        id: `note:${++this.#ids}`,
        role: 'note',
        text: `Mastra Code · run ${run.runId.slice(0, 8)} · ${
          run.autonomous ? 'approving its own tools, inside the sandbox' : 'asks before each edit and command'
        }`,
      });
    }
    if (event.type === 'text') {
      view.streamed = true;
      view.text ??= this.#push({ id: `coding:${++this.#ids}`, role: 'assistant', text: '' });
      view.text.text = bound(view.text.text + safeText(event.delta));
    } else if (event.type === 'tool_start') {
      view.text = undefined;
      const entry = this.#push({
        id: `coding-tool:${event.toolCallId}`,
        role: 'tool',
        text: '',
        tool: { name: safeText(event.toolName), args: event.args, state: 'running' },
      });
      view.tools.set(event.toolCallId, entry);
    } else if (event.type === 'tool_output') {
      const tool = view.tools.get(event.toolCallId)?.tool;
      if (tool) tool.output = bound((tool.output ?? '') + safeText(event.output));
    } else if (event.type === 'tool_end') {
      view.text = undefined;
      let entry = view.tools.get(event.toolCallId);
      // A declined tool never started, so it has no row yet.
      const asked = view.asked.get(event.toolCallId);
      entry ??= this.#push({
        id: `coding-tool:${event.toolCallId}`,
        role: 'tool',
        text: '',
        tool: { name: asked?.name ?? 'tool', args: asked?.args, state: 'running' },
      });
      if (entry.tool) {
        entry.tool.state = event.isError || event.denied ? 'error' : 'done';
        entry.tool.output = event.denied ? 'Declined' : bound(toolOutput(event.result));
      }
    } else if (event.type === 'approval') {
      const { toolCallId } = event;
      view.text = undefined;
      view.asked.set(toolCallId, { name: safeText(event.toolName), args: event.args });
      this.#ask({
        runId: run.runId,
        action: {
          tool: safeText(event.toolName),
          summary:
            `Mastra Code wants to run ${safeText(event.toolName)} in the coding sandbox` +
            // A subagent's own tools don't ask again.
            (event.toolName === 'subagent' ? '; the subagent then edits and runs commands without asking' : ''),
          details: (event.args ?? {}) as Record<string, unknown>,
        },
        resolve: approved =>
          void this.#coding?.respondApproval(run.runId, toolCallId, approved).catch((error: unknown) => {
            this.#push({ id: `error:${++this.#ids}`, role: 'error', text: describeError(error) });
            this.changed();
          }),
      });
    } else if (event.type === 'result') {
      if (!view.streamed && event.text)
        this.#push({ id: `coding:${++this.#ids}`, role: 'assistant', text: bound(safeText(event.text)) });
    } else if (event.type === 'error') {
      this.#push({ id: `error:${++this.#ids}`, role: 'error', text: safeText(event.message) });
    } else if (event.type === 'ended') {
      // Approvals of a run that is over can't be answered any more.
      this.#approvals = this.#approvals.filter(pending => pending.runId !== run.runId);
      this.#codingView = undefined;
      this.#endNotice(run, event);
    }
    this.changed();
  }

  #endNotice(run: CodingRunRecord, event: Extract<CodingEvent, { type: 'ended' }>) {
    const id = run.runId.slice(0, 8);
    const note = (text: string) => this.#push({ id: `note:${++this.#ids}`, role: 'note', text });
    const error = (text: string) => this.#push({ id: `error:${++this.#ids}`, role: 'error', text: safeText(text) });
    if (event.reason === 'stopped') note(`Stopped run ${id}. Changes it finished stay in the sandbox.`);
    else if (event.reason === 'sandbox_lost')
      error(`The coding sandbox went away during run ${id}. The next coding task starts a fresh one.`);
    else if (event.exitCode === 0 && run.outcome?.status !== 'error') note(`Run ${id} finished.`);
    else
      error(
        `Run ${id} failed${event.exitCode === null ? '' : ` (exit ${event.exitCode})`}: ${
          run.outcome?.error ?? event.message ?? 'no output'
        }`,
      );
  }

  handleKey(data: string): boolean {
    if (isKey(data, 'ctrl+o') && this.#delegated && this.fleet) {
      this.fleet.onOpenThread(this.#delegated.agentId, this.#delegated.threadId);
      return true;
    }
    const approval = this.#approvals[0];
    if (approval && !this.#field.value && (data === 'y' || data === 'n')) {
      this.#approvals.shift();
      approval.resolve(data === 'y');
      this.changed();
      return true;
    }
    if (isKey(data, 'escape')) {
      if (approval) {
        this.#approvals.shift();
        approval.resolve(false);
        this.changed();
        return true;
      }
      if (this.#running) {
        this.#abort?.abort();
        return true;
      }
      if (this.#coding?.active) {
        this.#notice = 'Stopping the coding run…';
        this.changed();
        void this.#coding.stop().then(
          () => {
            this.#notice = '';
            this.changed();
          },
          (error: unknown) => {
            this.#notice = `Stopping the coding run failed: ${describeError(error)}`;
            this.changed();
          },
        );
        return true;
      }
      // The draft survives Escape; backtracking to the rail must not lose typed text.
      return false;
    }
    if (isKey(data, 'pageUp')) {
      this.#scroll = Math.min(this.#maxScroll, this.#scroll + this.#viewport);
      this.changed();
      return true;
    }
    if (isKey(data, 'pageDown')) {
      this.#scroll = Math.max(0, this.#scroll - this.#viewport);
      this.changed();
      return true;
    }
    if (this.#field.handleKey(data)) {
      this.changed();
      return true;
    }
    return false;
  }

  wheel(direction: 1 | -1): boolean {
    this.#scroll = Math.max(0, Math.min(this.#maxScroll, this.#scroll - direction * 3));
    this.changed();
    return true;
  }

  #transcript(width: number): string[] {
    if (this.#setup) return errorCard(bound(this.#setup), width);
    if (!this.#entries.length)
      return [
        ...(this.welcome
          ? [CHAT_INDENT_STR + theme.fg('text', fitLine(safeText(welcomeLine(this.welcome)), width - 2))]
          : []),
        ...INTRO.split('\n').map(line => CHAT_INDENT_STR + theme.fg('muted', fitLine(line, width - 2))),
      ];
    const lines: string[] = [];
    const add = (chunk: string[]) => {
      if (!chunk.length) return;
      if (lines.length) lines.push('');
      lines.push(...chunk);
    };
    for (const entry of this.#entries) {
      if (entry.role === 'user') add(userMessage(entry.text, width));
      else if (entry.role === 'tool' && entry.tool) add(toolExecution(entry.tool, width));
      else if (entry.role === 'error') add(errorCard(entry.text, width));
      else if (entry.role === 'note') add([CHAT_INDENT_STR + theme.fg('muted', fitLine(entry.text, width - 2))]);
      else if (entry.text) add(assistantMessage(entry.text, width));
    }
    const approval = this.#approvals[0];
    if (approval)
      add([
        ...toolExecution(
          { name: safeText(approval.action.tool), args: approval.action.details, state: 'running' },
          width,
        ),
        ...wrapTextWithAnsi(safeText(approval.action.summary), Math.max(10, width - 4)).map(
          line => CHAT_INDENT_STR + theme.fg('warning', line),
        ),
        ...approvalPrompt(width),
        ...(this.#approvals.length > 1
          ? [CHAT_INDENT_STR + theme.fg('muted', `${this.#approvals.length - 1} more waiting`)]
          : []),
      ]);
    return lines.length > maxLines
      ? [theme.fg('muted', `… ${lines.length - maxLines} earlier lines hidden`), ...lines.slice(-maxLines)]
      : lines;
  }

  /** What Esc does now, as the footer names it: decline an approval, interrupt Operator, stop coding, or leave. */
  get escape(): string {
    if (this.#approvals.length) return 'Esc decline';
    if (this.#running) return 'Esc interrupt';
    if (this.#coding?.active) return 'Esc stop coding';
    return 'Esc navigation';
  }

  /** What the working row says: waiting on an approval, the tool running now, or who is at work. */
  #doing(): string {
    if (this.#approvals.length) return 'awaiting approval';
    const last = this.#entries.at(-1)?.tool;
    if (last?.state === 'running') return `running ${last.name}`;
    return this.#running ? 'working' : 'coding';
  }

  render(width: number, height: number, focused: boolean): string[] {
    const inner = width - 1;
    const lines = this.#transcript(inner);
    const approving = this.#approvals.length > 0;
    const field = this.#field.render(inner - 4, PROMPT_ROWS, focused && !approving, this.env.theme);
    const viewport = Math.max(1, height - 5 - field.length);
    this.#viewport = viewport;
    this.#maxScroll = Math.max(0, lines.length - viewport);
    const offset = Math.min(this.#scroll, this.#maxScroll);
    const end = Math.max(viewport, lines.length - offset);
    const coding = this.#coding?.active;
    const status = this.#setup
      ? ['warning', 'Setup needed']
      : this.#approvals.length
        ? ['warning', 'Approval required']
        : this.#running
          ? ['accent', 'Working']
          : coding
            ? ['accent', 'Coding']
            : (['success', 'Ready'] as const);
    const hint = (offset ? `${offset} lines below · ` : '') + 'PgUp/PgDn';
    const top = statusLine(
      [
        theme.bold(theme.fg('accent', 'Operator')),
        theme.fg(status[0] as 'accent', `● ${status[1]}`),
        ...(coding
          ? [theme.fg('muted', `Mastra Code ${coding.runId.slice(0, 8)} · ${this.#coding?.sandboxId ?? ''}`)]
          : []),
      ],
      theme.fg('muted', hint),
      inner,
    );
    const now = Date.now();
    const workingSince = this.#runStartedAt ?? this.#codingView?.startedAt;
    return [
      ...block(lines.slice(Math.max(0, end - viewport), end), viewport),
      this.#notice
        ? ` ${theme.fg(this.#notice.startsWith(READY) ? 'success' : 'warning', safeText(this.#notice))}`
        : '',
      workingSince !== undefined
        ? workingRow(
            now - workingSince,
            now,
            'Esc',
            this.#doing(),
            this.#approvals.length ? 'decline' : this.#running ? 'interrupt' : 'stop',
          )
        : '',
      ...promptPanel(field, this.#field.value, inner, focused && !approving),
      top,
    ].map(line => ` ${fitLine(line, inner)}`);
  }
}

/** A `delegate_task` result that went through: who has the task, and in which thread. */
function delegation(result: unknown): { agentId: string; agentName: string; threadId: string } | undefined {
  const value = result as { delegated?: unknown; agentId?: unknown; agentName?: unknown; threadId?: unknown };
  if (value?.delegated !== true || typeof value.agentId !== 'string' || typeof value.threadId !== 'string')
    return undefined;
  return {
    agentId: value.agentId,
    agentName: safeText(typeof value.agentName === 'string' ? value.agentName : value.agentId),
    threadId: value.threadId,
  };
}

/** Model and tool text is unbounded; cap it before layout. */
function bound(text: string): string {
  return text.length > maxEntryCharacters ? `${text.slice(0, maxEntryCharacters)}…` : text;
}
