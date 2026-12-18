import { randomUUID } from 'node:crypto';
import type { PlatformAgent, PlatformThreadSubscription } from '@mastra/platform';
import wrapAnsi from 'wrap-ansi';
import { isKey } from './components/keys.js';
import { Screen } from './components/screen.js';
import type { Env } from './components/screen.js';
import { block, fitLine } from './components/style.js';
import { TextArea } from './components/text-area.js';
import { accumulate, describeError, emptyConversation, safeText, statusOf } from './conversation.js';
import type { Conversation, Entry } from './conversation.js';
import {
  approvalPrompt,
  assistantMessage,
  errorCard,
  pendingUserMessage,
  PROMPT_ROWS,
  promptPanel,
  statusLine,
  toolExecution,
  userMessage,
  workingRow,
} from './mastracode/messages.js';
import { CHAT_INDENT_STR, getThemeGeneration, theme } from './mastracode/theme.js';
import type { MemoryLink, TraceLink } from './navigation.js';

const help =
  '/help · /info · /config · /trace · /memory · /rename Name · /instructions Text · /model provider/model · /approve toolCallId · /decline toolCallId · /stop · /reconnect · /delete agentId';

export interface ThreadHandlers {
  onDraft: (draft: string) => void;
  onSent: () => void;
  onDeleted: () => void;
  onTrace?: (link: Omit<TraceLink, 'id'>) => void;
  onMemory?: (link: Omit<MemoryLink, 'id'>) => void;
  onConfig?: () => void;
}

/**
 * One conversation: subscribes to the hosted thread while it exists. Disposing only detaches the
 * observer; a run in progress keeps going on Platform.
 */
export class Thread extends Screen {
  #conversation: Conversation = emptyConversation;
  #notice = '';
  #detail = '';
  #connected = false;
  #busy = false;
  #scroll = 0;
  #revision = 0;
  #sending = false;
  /** Last viewport size, so paging moves one screen. */
  #viewport = 1;
  #maxScroll = 0;
  /** When the current run was first seen running here, for the Working row's elapsed time. */
  #runStartedAt?: number;
  readonly #field: TextArea;

  constructor(
    env: Env,
    private readonly agent: PlatformAgent,
    private readonly resourceId: string,
    readonly threadId: string,
    draft: string,
    private readonly handlers: ThreadHandlers,
  ) {
    super(env);
    this.#field = new TextArea({
      placeholder: 'Message or /help',
      onChange: value => handlers.onDraft(value),
      onSubmit: value => void this.#submit(value),
    });
    this.#field.value = draft;
    this.changed();
  }

  protected override effects(): void {
    this.effect('subscribe', [this.#revision], () => {
      const { agent, resourceId, threadId } = this;
      let disposed = false;
      let stream: PlatformThreadSubscription | undefined;
      let approvalEpoch = 0;
      const recoverApprovals = async () => {
        const epoch = ++approvalEpoch;
        try {
          const result = await agent.conversation.listSuspendedRuns({ resourceId, threadId });
          if (disposed || epoch !== approvalEpoch) return;
          const approvals = result.runs
            .flatMap(run => run.toolCalls)
            .flatMap(call =>
              call.requiresApproval && call.toolCallId
                ? [
                    {
                      id: call.toolCallId,
                      name: call.toolName ?? 'Tool',
                      args: call.args,
                    },
                  ]
                : [],
            );
          this.#conversation = { ...this.#conversation, approvals };
        } catch (error) {
          if (!disposed) this.#notice = `Could not load pending tools: ${describeError(error)}`;
        }
        if (!disposed) this.changed();
      };
      void (async () => {
        stream = await agent.conversation.subscribeToThread({
          resourceId,
          threadId,
          withInitialHistory: { perPage: 100 },
        });
        if (disposed) {
          stream.unsubscribe();
          return;
        }
        await stream.processDataStream({
          reconnect: { maxRetries: 5, delayMs: 1500 },
          idleTimeoutMs: 60_000,
          onChunk: chunk => {
            if (disposed) return;
            if (chunk.type === 'thread-history') {
              this.#connected = true;
              if (chunk.payload.messages.length) void recoverApprovals();
            }
            if (chunk.type === 'tool-call-resumed' || chunk.type === 'tool-call-approval' || chunk.type === 'start')
              approvalEpoch++;
            this.#conversation = accumulate(this.#conversation, chunk);
            this.changed();
          },
        });
        if (!disposed) {
          this.#connected = false;
          this.#notice = 'Disconnected. /reconnect to resume.';
          this.changed();
        }
      })().catch(error => {
        if (disposed) return;
        this.#connected = false;
        this.#notice =
          statusOf(error) === 401
            ? `${describeError(error)} Then /reconnect.`
            : `${describeError(error)} · /reconnect to retry`;
        this.changed();
      });
      return () => {
        disposed = true;
        stream?.unsubscribe();
      };
    });
    const running = this.#conversation.status === 'Running';
    if (running) this.#runStartedAt ??= Date.now();
    else this.#runStartedAt = undefined;
    // Ticks the Working row's elapsed time while a run is active.
    this.effect('working', [running], () => {
      if (!running) return;
      const timer = setInterval(() => this.env.invalidate(), 1000);
      return () => clearInterval(timer);
    });
  }

  get draft(): string {
    return this.#field.value;
  }

  handleKey(data: string): boolean {
    if (isKey(data, 'pageUp')) {
      this.#scroll = Math.min(this.#maxScroll, Math.min(this.#scroll, this.#maxScroll) + this.#viewport);
      this.env.invalidate();
      return true;
    }
    if (isKey(data, 'pageDown')) {
      this.#scroll = Math.max(0, Math.min(this.#scroll, this.#maxScroll) - this.#viewport);
      this.env.invalidate();
      return true;
    }
    if (isKey(data, 'escape') && this.#detail) {
      this.#detail = '';
      this.#scroll = 0;
      this.env.invalidate();
      return true;
    }
    if (this.#busy) return false;
    // Like Mastra Code's approval card: with the prompt empty, y approves and n declines the pending tool.
    const approval = this.#conversation.approvals[0];
    if (approval && !this.#field.value && (data === 'y' || data === 'n')) {
      void this.#submit(`${data === 'y' ? '/approve' : '/decline'} ${approval.id}`);
      return true;
    }
    const consumed = this.#field.handleKey(data);
    if (consumed) this.env.invalidate();
    return consumed;
  }

  #setDraft(value: string) {
    this.#field.value = value;
    this.handlers.onDraft(value);
  }

  async #submit(value: string) {
    const text = value.trim();
    if (!text || this.#sending) return;
    const { agent, resourceId, threadId, handlers } = this;
    const notice = (message: string) => {
      this.#notice = message;
      this.changed();
    };
    if (!text.startsWith('/') && !this.#connected) return notice('Wait for the thread connection, or use /reconnect.');
    this.#sending = true;
    this.#busy = true;
    this.#notice = '';
    this.#detail = '';
    this.#setDraft('');
    this.#scroll = 0;
    this.changed();
    let optimisticId: string | undefined;
    const conversation = this.#conversation;
    try {
      if (text === '/help') {
        this.#detail = help.split(' · ').join('\n');
        this.#scroll = Number.MAX_SAFE_INTEGER;
      } else if (text === '/trace') {
        if (!conversation.traceId && !conversation.lastRunId && !conversation.entries.length)
          this.#notice = 'This thread has no runs to trace yet.';
        else if (!handlers.onTrace) this.#notice = 'Traces are not available here.';
        else handlers.onTrace({ threadId, traceId: conversation.traceId, runId: conversation.lastRunId });
      } else if (text === '/config') {
        if (!handlers.onConfig) this.#notice = 'Configuration is not available here.';
        else handlers.onConfig();
      } else if (text === '/memory') {
        if (!handlers.onMemory) this.#notice = 'Memory is not available here.';
        else handlers.onMemory({ agentId: agent.id, agentName: agent.name, threadId, resourceId });
      } else if (text === '/reconnect') {
        this.#connected = false;
        this.#revision++;
      } else if (text === '/info') {
        const details = await agent.details();
        this.#detail = safeText(JSON.stringify(details, undefined, 2));
        this.#scroll = Number.MAX_SAFE_INTEGER;
      } else if (text === '/stop') {
        if (!conversation.activeRunId) throw new Error('No active run is known. Reconnect to refresh the thread.');
        const result = await agent.conversation.abortThread({
          resourceId,
          threadId,
          expectedRunId: conversation.activeRunId,
        });
        this.#notice = result.aborted ? 'Stop requested.' : 'The run is no longer active.';
      } else if (text.startsWith('/approve ') || text.startsWith('/decline ')) {
        await agent.conversation.sendToolApproval({
          resourceId,
          threadId,
          toolCallId: text.slice(text.indexOf(' ') + 1).trim(),
          approved: text.startsWith('/approve '),
        });
      } else if (text.startsWith('/rename ') || text.startsWith('/instructions ') || text.startsWith('/model ')) {
        // The same checked save as the configuration editor: only the changed field is sent.
        const space = text.indexOf(' ');
        const command = text.slice(1, space);
        const value = text.slice(space + 1).trim();
        const baseline = await agent.configuration.read();
        if (command === 'instructions' && typeof baseline.instructions !== 'string')
          throw new Error('Not changed: instructions are blocks; use /config.');
        const field = command === 'rename' ? 'name' : command;
        const saved = await agent.configuration.update(baseline, { [field]: value });
        if (!this.disposed) {
          this.#notice = !saved.changed.length
            ? 'Already set; nothing saved.'
            : saved.runtimeWarning
              ? `Saved. ${saved.runtimeWarning}`
              : command === 'rename'
                ? 'Agent renamed.'
                : command === 'model'
                  ? 'Model updated.'
                  : 'Instructions updated.';
          handlers.onSent();
        }
      } else if (text === `/delete ${agent.id}`) {
        await agent.delete();
        if (!this.disposed) handlers.onDeleted();
      } else if (text.startsWith('/delete'))
        this.#notice = `Deletes this agent and its workspace. Confirm by typing /delete ${agent.id}`;
      else if (text.startsWith('/')) this.#notice = help;
      else {
        const id = randomUUID();
        optimisticId = id;
        this.#conversation = {
          ...this.#conversation,
          entries: [...this.#conversation.entries, { id, role: 'user', text: safeText(text) }],
        };
        this.changed();
        const response = await agent.conversation.sendMessage({
          resourceId,
          threadId,
          message: { contents: text, metadata: { clientMessageId: id } },
        });
        if (!response.accepted) throw new Error('Message was not accepted.');
        if (!this.disposed) {
          this.#conversation = { ...this.#conversation, lastRunId: response.runId };
          handlers.onSent();
        }
      }
    } catch (error) {
      if (!this.disposed) {
        this.#notice = describeError(error);
        this.#setDraft(value);
        if (optimisticId)
          this.#conversation = {
            ...this.#conversation,
            entries: this.#conversation.entries.filter(entry => entry.id !== optimisticId),
          };
      }
    } finally {
      this.#sending = false;
      this.#busy = false;
      this.changed();
    }
  }

  render(width: number, height: number, focused: boolean): string[] {
    const conversation = this.#conversation;
    const inner = width - 1;
    const lines = this.#detail
      ? wrap(this.#detail, inner - CHAT_INDENT_STR.length).map(text => CHAT_INDENT_STR + theme.fg('text', text))
      : transcript(conversation, inner);
    const field = this.#busy
      ? [theme.fg('muted', 'Sending…')]
      : this.#field.render(inner - 4, PROMPT_ROWS, focused, this.env.theme);
    const viewport = Math.max(1, height - 5 - field.length);
    const maxScroll = Math.max(0, lines.length - viewport);
    this.#viewport = viewport;
    this.#maxScroll = maxScroll;
    const offset = Math.min(this.#scroll, maxScroll);
    const end = Math.max(viewport, lines.length - offset);
    const statusColor =
      conversation.status === 'Ready'
        ? 'success'
        : conversation.status === 'Running'
          ? 'accent'
          : conversation.status === 'Approval required'
            ? 'warning'
            : conversation.status === 'Run failed'
              ? 'error'
              : this.#connected
                ? 'secondary'
                : 'muted';
    const hint =
      (offset ? `${offset} lines below · ` : '') +
      'PgUp/PgDn' +
      (conversation.hasMore ? ' · latest 100 messages' : '') +
      (this.#detail ? ' · Esc closes details' : '');
    const status = statusLine(
      [
        theme.bold(theme.fg('accent', safeText(this.agent.name))),
        theme.fg(statusColor, `● ${safeText(conversation.status)}`),
        theme.fg('muted', safeText(this.threadId)),
        ...(conversation.traceId ? [theme.fg('muted', `trace ${safeText(conversation.traceId)}`)] : []),
      ],
      theme.fg('muted', hint),
      inner,
    );
    const now = Date.now();
    const content = [
      ...block(lines.slice(Math.max(0, end - viewport), end), viewport),
      this.#notice ? ` ${theme.fg('warning', safeText(this.#notice))}` : '',
      this.#runStartedAt !== undefined ? workingRow(now - this.#runStartedAt, now, '/stop') : '',
      ...promptPanel(field, this.#field.value, inner, focused),
      status,
    ];
    return content.map(line => ` ${fitLine(line, inner)}`);
  }
}

// Remote text is untrusted and can be arbitrarily long: cap it before wrapping.
const maxEntryCharacters = 20_000;
const maxLines = 5_000;

function bound(text: string): string {
  return safeText(
    text.length > maxEntryCharacters
      ? `${text.slice(0, maxEntryCharacters)}\n… truncated ${text.length - maxEntryCharacters} characters`
      : text,
  );
}

function wrap(text: string, width: number): string[] {
  return wrapAnsi(bound(text), Math.max(1, width), { hard: true, trim: false }).split('\n');
}

/** Tool arguments come from the model: strip control sequences from every string before display. */
function cleanArgs(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return bound(value);
  if (depth > 8 || typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) return value.map(item => cleanArgs(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [safeText(key), cleanArgs(item, depth + 1)]));
}

const rendered = new WeakMap<Entry, { key: string; lines: string[] }>();

function entryLines(entry: Entry, width: number): string[] {
  const key = `${width}:${getThemeGeneration()}`;
  const cached = rendered.get(entry);
  if (cached?.key === key) return cached.lines;
  let lines: string[];
  if (entry.role === 'user')
    lines = entry.pending ? pendingUserMessage(bound(entry.text), width) : userMessage(bound(entry.text), width);
  else if (entry.role === 'tool' && entry.tool)
    lines = toolExecution(
      {
        name: safeText(entry.tool.name),
        args: cleanArgs(entry.tool.args),
        state: entry.tool.state,
        output: entry.tool.output === undefined ? undefined : bound(entry.tool.output),
      },
      width,
    );
  else if (entry.role === 'error') lines = errorCard(bound(entry.text), width);
  else lines = assistantMessage(bound(entry.text), width);
  rendered.set(entry, { key, lines });
  return lines;
}

/** The conversation as Mastra Code lays out its chat: one blank row between messages and tool calls. */
function transcript(conversation: Conversation, width: number): string[] {
  if (!conversation.entries.length && !conversation.approvals.length)
    return wrap(
      'Send a message to start the thread. Runs keep going when you switch sections, threads or quit.',
      width - 2,
    ).map(text => CHAT_INDENT_STR + theme.fg('muted', text));
  const waiting = new Set(conversation.approvals.map(call => `tool:${call.id}`));
  const lines: string[] = [];
  const add = (block: string[]) => {
    if (!block.length) return;
    if (lines.length) lines.push('');
    lines.push(...block);
  };
  for (const entry of conversation.entries) {
    const block = entryLines(entry, width);
    // The approval card sits directly under the call it asks about.
    add(waiting.has(entry.id) ? [...block, ...approvalPrompt(width)] : block);
  }
  // Approvals recovered for calls the loaded history doesn't show.
  for (const call of conversation.approvals) {
    if (conversation.entries.some(entry => entry.id === `tool:${call.id}`)) continue;
    add([
      ...toolExecution({ name: safeText(call.name), args: cleanArgs(call.args), state: 'running' }, width),
      ...approvalPrompt(width),
    ]);
  }
  return lines.length > maxLines
    ? [theme.fg('muted', `… ${lines.length - maxLines} earlier lines hidden`), ...lines.slice(-maxLines)]
    : lines;
}
