import type { MastraProject, WorkstationAssistant, WorkstationAssistantAction } from '@mastra/platform';
import { isKey } from '../components/keys.js';
import { Screen } from '../components/screen.js';
import type { Env } from '../components/screen.js';
import { block, fitLine } from '../components/style.js';
import { TextField } from '../components/text-field.js';
import { describeError, safeText, toolOutput } from '../conversation.js';
import type { Entry } from '../conversation.js';
import {
  approvalPrompt,
  assistantMessage,
  errorCard,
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
}

const maxEntryCharacters = 20_000;
const maxLines = 2_000;

const INTRO =
  'Ask in plain language: agents, traces, infrastructure, knowledge, memory, connections.\n' +
  'The assistant reads this project with your credentials and asks before every change.';

/**
 * The prompt-driven workstation assistant: a local agent whose inference runs on the project's
 * Mastra Gateway and whose tools are this SDK. Every change it wants to make renders an approval
 * card first; y lets it proceed, n declines without writing anything.
 */
export class Assistant extends Screen {
  #entries: Entry[] = [];
  /** The conversation so far, resent to the model each turn (the assistant keeps no hosted thread). */
  #messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  #assistant?: WorkstationAssistant;
  /** The resolved Gateway key: configured, loaded from the key store, or created by this Workstation. */
  #key?: string;
  #setup?: string;
  #approval?: { action: WorkstationAssistantAction; resolve: (approved: boolean) => void };
  #running = false;
  #runStartedAt?: number;
  #abort?: AbortController;
  #notice = '';
  #scroll = 0;
  #viewport = 1;
  #maxScroll = 0;
  #ids = 0;
  readonly #field: TextField;

  constructor(
    env: Env,
    private readonly project: MastraProject,
    private readonly projectId: string,
    private readonly gateway: AssistantGatewayOptions = {},
  ) {
    super(env);
    this.#field = new TextField({
      placeholder: 'Ask the assistant… (y/n answers an approval)',
      onChange: value => env.dirty.set('assistant', value ? 'an assistant prompt' : undefined),
      onSubmit: value => this.#submit(value),
    });
  }

  override dispose(): void {
    this.#declinePending();
    this.#abort?.abort();
    super.dispose();
  }

  /** A pending approval never outlives the screen or a stopped run: unanswered means declined. */
  #declinePending() {
    const pending = this.#approval;
    this.#approval = undefined;
    pending?.resolve(false);
  }

  #ensure(): WorkstationAssistant | undefined {
    if (this.#assistant) return this.#assistant;
    try {
      this.#assistant = this.project.getAssistant({
        confirm: action =>
          new Promise<boolean>(resolve => {
            this.#approval = { action, resolve };
            this.changed();
          }),
        ...this.gateway,
        gatewayApiKey: this.#key,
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
      this.#notice = 'Created the "Mastra Workstation" Gateway key ($25/month limit; change it on the Gateway page).';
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

  #submit(value: string) {
    const text = value.trim();
    if (!text) return;
    if (this.#running) {
      this.#notice = 'The assistant is still answering; Esc stops it.';
      this.changed();
      return;
    }
    this.#field.value = '';
    this.env.dirty.set('assistant', undefined);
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

  handleKey(data: string): boolean {
    const approval = this.#approval;
    if (approval && !this.#field.value && (data === 'y' || data === 'n')) {
      this.#approval = undefined;
      approval.resolve(data === 'y');
      this.changed();
      return true;
    }
    if (isKey(data, 'escape')) {
      if (this.#approval) {
        this.#declinePending();
        this.changed();
        return true;
      }
      if (this.#running) {
        this.#abort?.abort();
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
      return INTRO.split('\n').map(line => CHAT_INDENT_STR + theme.fg('muted', fitLine(line, width - 2)));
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
      else if (entry.text) add(assistantMessage(entry.text, width));
    }
    const approval = this.#approval;
    if (approval)
      add([
        ...toolExecution(
          { name: safeText(approval.action.tool), args: approval.action.details, state: 'running' },
          width,
        ),
        CHAT_INDENT_STR + theme.fg('warning', fitLine(safeText(approval.action.summary), width - 2)),
        ...approvalPrompt(width),
      ]);
    return lines.length > maxLines
      ? [theme.fg('muted', `… ${lines.length - maxLines} earlier lines hidden`), ...lines.slice(-maxLines)]
      : lines;
  }

  render(width: number, height: number, focused: boolean): string[] {
    const inner = width - 1;
    const lines = this.#transcript(inner);
    const viewport = Math.max(1, height - 6);
    this.#viewport = viewport;
    this.#maxScroll = Math.max(0, lines.length - viewport);
    const offset = Math.min(this.#scroll, this.#maxScroll);
    const end = Math.max(viewport, lines.length - offset);
    const status = this.#setup
      ? ['warning', 'Setup needed']
      : this.#approval
        ? ['warning', 'Approval required']
        : this.#running
          ? ['accent', 'Working']
          : (['success', 'Ready'] as const);
    const hint = (offset ? `${offset} lines below · ` : '') + 'PgUp/PgDn · every change asks first';
    const top = statusLine(
      [theme.bold(theme.fg('accent', 'Workstation')), theme.fg(status[0] as 'accent', `● ${status[1]}`)],
      theme.fg('muted', hint),
      inner,
    );
    const now = Date.now();
    const field = this.#field.render(inner - 4, focused && !this.#approval, this.env.theme);
    return [
      ...block(lines.slice(Math.max(0, end - viewport), end), viewport),
      this.#notice ? ` ${theme.fg('warning', safeText(this.#notice))}` : '',
      this.#runStartedAt !== undefined ? workingRow(now - this.#runStartedAt, now, 'Esc') : '',
      ...promptPanel(field, this.#field.value, inner, focused && !this.#approval),
      top,
    ].map(line => ` ${fitLine(line, inner)}`);
  }
}

/** Model and tool text is unbounded; cap it before layout. */
function bound(text: string): string {
  return text.length > maxEntryCharacters ? `${text.slice(0, maxEntryCharacters)}…` : text;
}
