import { randomUUID } from 'node:crypto';
import { visibleWidth } from '@earendil-works/pi-tui';
import type { PlatformAgent, PlatformThreadSubscription } from '@mastra/platform';
import chalk from 'chalk';
import wrapAnsi from 'wrap-ansi';
import { isKey } from './components/keys.js';
import { Screen } from './components/screen.js';
import type { Env } from './components/screen.js';
import { block, fitLine } from './components/style.js';
import { TextArea } from './components/text-area.js';
import { accumulate, describeError, emptyConversation, safeText, statusOf } from './conversation.js';
import type { Conversation, Entry } from './conversation.js';
import { FollowView } from './follow/view.js';
import type { FollowState } from './follow/view.js';
import {
  approvalPrompt,
  assistantMessage,
  errorCard,
  pendingUserMessage,
  PROMPT_ROWS,
  promptPanel,
  statusLine,
  notificationCard,
  otherSignal,
  stateSignal,
  toolExecution,
  userMessage,
  workingRow,
} from './mastracode/messages.js';
import { CHAT_INDENT_STR, getThemeGeneration, surfaceShade, theme } from './mastracode/theme.js';
import type { MemoryLink, TraceLink } from './navigation.js';

/** Chunks closer together than this after a subscription's history are its replay, not live output. */
const REPLAY_GAP_MS = 250;

/** How often the open follow view reads the sandbox's disk again. */
export const FOLLOW_POLL_MS = 3000;

const help = [
  'Buttons above the prompt:',
  '  Files (Ctrl+F): what the agent changed on its sandbox',
  '  Trace: the latest run',
  "  Memory: the thread's messages",
  '  Config (Ctrl+E): name, instructions, model and the rest',
  '  Info: what the agent is made of',
  '  Stop, Approve (y), Decline (n), Reconnect: when they apply',
  'Typed:',
  '  /rename Name',
  '  /instructions Text',
  '  /model provider/model',
  '  /delete agentId',
].join('\n');

/** A button above the prompt, and the command a click on it runs. */
interface ThreadButton {
  label: string;
  key?: string;
  command: string;
}

export interface ThreadHandlers {
  onDraft: (draft: string) => void;
  onSent: () => void;
  onDeleted: () => void;
  onTrace?: (link: Omit<TraceLink, 'id'>) => void;
  onMemory?: (link: Omit<MemoryLink, 'id'>) => void;
  onConfig?: () => void;
  /** The name of another of the project's agents, for notes it sends this one. */
  agentName?: (agentId: string) => string | undefined;
  /** What the agent has changed on its sandbox's disk in this thread, for the follow view. */
  changes?: () => Promise<FollowState>;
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
  /** Transcript length at the last render: while scrolled up, new lines below don't move what's on screen. */
  #lineCount = 0;
  /** When the current run was first seen running here, for the Working row's elapsed time. */
  #runStartedAt?: number;
  /** The agent's changes on its sandbox's disk, shown instead of the conversation while open. */
  #follow?: FollowView;
  /** Bumped to read the sandbox again while the follow view is open. */
  #followTick = 0;
  /** Where the last render put the buttons: their row, and each one's columns. */
  #buttons: { row: number; spans: Array<{ from: number; to: number; command: string }> } = { row: -1, spans: [] };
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
        // Chunks that follow the opening history in one burst are replayed from the thread's PubSub
        // rather than live; see ChunkContext. A pause ends the burst.
        let replaying = false;
        let lastChunkAt = 0;
        await stream.processDataStream({
          reconnect: { maxRetries: 5, delayMs: 1500 },
          idleTimeoutMs: 60_000,
          onChunk: chunk => {
            if (disposed) return;
            const now = Date.now();
            if (now - lastChunkAt > REPLAY_GAP_MS) replaying = false;
            lastChunkAt = now;
            if (chunk.type === 'thread-history') {
              this.#connected = true;
              replaying = true;
              if (chunk.payload.messages.length) void recoverApprovals();
            }
            if (chunk.type === 'tool-call-resumed' || chunk.type === 'tool-call-approval' || chunk.type === 'start')
              approvalEpoch++;
            this.#conversation = accumulate(this.#conversation, chunk, { replayed: replaying });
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
    // While the follow view is open it reads the sandbox's disk: at once when a tool finishes, since
    // that is when files change, and every few seconds for whatever changed them some other way.
    const follow = this.#follow;
    const finished = this.#conversation.entries.filter(entry => entry.tool && entry.tool.state !== 'running').length;
    this.effect('follow', [follow, this.#followTick, finished], () => {
      if (!follow) return;
      const read = this.handlers.changes;
      if (!read) {
        follow.update({ status: 'unavailable', message: "An agent's files can't be followed here." });
        this.env.invalidate();
        return;
      }
      let disposed = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      void read()
        .then(
          state => ({ state }),
          (error: unknown) => ({ state: { status: 'unavailable', message: describeError(error) } as const }),
        )
        .then(({ state }) => {
          // A newer read took over; this one's answer may be older than it.
          if (disposed) return;
          follow.update(state);
          this.env.invalidate();
          timer = setTimeout(() => {
            this.#followTick++;
            this.changed();
          }, FOLLOW_POLL_MS);
        });
      return () => {
        disposed = true;
        clearTimeout(timer);
      };
    });
  }

  get draft(): string {
    return this.#field.value;
  }

  /** Whether the file follow view, rather than the conversation, has the pane. */
  get following(): boolean {
    return Boolean(this.#follow);
  }

  #toggleFollow() {
    this.#follow = this.#follow ? undefined : new FollowView();
    this.changed();
  }

  handleKey(data: string): boolean {
    if (isKey(data, 'ctrl+f')) return (this.#toggleFollow(), true);
    if (this.#follow) {
      if (isKey(data, 'escape')) return (this.#toggleFollow(), true);
      const consumed = this.#follow.handleKey(data);
      if (consumed) this.env.invalidate();
      return consumed;
    }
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

  /** Says `message` under the conversation. */
  notify(message: string) {
    this.#notice = message;
    this.changed();
  }

  /** Puts `text` in the prompt for the user to finish, saying so in `notice`; the conversation shows. */
  prefill(text: string, notice: string) {
    this.#follow = undefined;
    this.#setDraft(text);
    this.#notice = notice;
    this.changed();
  }

  /** A click on a button runs its command; the draft in the prompt stays. */
  click(row: number, col: number): boolean {
    if (this.#follow || row !== this.#buttons.row) return false;
    const button = this.#buttons.spans.find(span => col >= span.from && col < span.to);
    if (!button) return false;
    void this.#submit(button.command, { keepDraft: true });
    return true;
  }

  async #submit(value: string, options: { keepDraft?: boolean } = {}) {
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
    if (!options.keepDraft) this.#setDraft('');
    this.#scroll = 0;
    this.changed();
    let optimisticId: string | undefined;
    const conversation = this.#conversation;
    try {
      if (text === '/help') {
        this.#detail = help;
        this.#scroll = Number.MAX_SAFE_INTEGER;
      } else if (text === '/files') {
        this.#follow = new FollowView();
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
      else if (text.startsWith('/')) this.#notice = `${text.split(' ')[0]} isn't a command; /help lists them.`;
      else {
        const id = randomUUID();
        optimisticId = id;
        this.#conversation = {
          ...this.#conversation,
          entries: [...this.#conversation.entries, { id, role: 'user', text: safeText(text), local: true }],
        };
        this.changed();
        const response = await agent.conversation.sendMessage({
          resourceId,
          threadId,
          message: { contents: text, metadata: { clientMessageId: id } },
        });
        if (!response.accepted) throw new Error('Message was not accepted.');
        if (!this.disposed) {
          const runId = response.runId;
          const known = runId && this.#conversation.ended.includes(runId);
          this.#conversation = {
            ...this.#conversation,
            lastRunId: runId,
            // The run is under way now, even before its first output arrives.
            ...(runId && !known ? { activeRunId: runId, status: 'Running' } : {}),
          };
          handlers.onSent();
        }
      }
    } catch (error) {
      if (!this.disposed) {
        this.#notice = describeError(error);
        if (!options.keepDraft) this.#setDraft(value);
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

  /** The mouse wheel scrolls the conversation three lines a notch, as terminals do. */
  wheel(direction: 1 | -1): boolean {
    if (this.#follow) return false;
    this.#scroll = Math.max(0, Math.min(this.#maxScroll, Math.min(this.#scroll, this.#maxScroll) - direction * 3));
    this.env.invalidate();
    return true;
  }

  render(width: number, height: number, focused: boolean): string[] {
    const conversation = this.#conversation;
    const inner = width - 1;
    if (this.#follow) return this.#renderFollow(this.#follow, inner, height);
    const lines = this.#detail
      ? wrap(this.#detail, inner - CHAT_INDENT_STR.length).map(text => CHAT_INDENT_STR + theme.fg('text', text))
      : transcript(conversation, inner, this.handlers.agentName);
    const field = this.#busy
      ? [theme.fg('muted', 'Sending…')]
      : this.#field.render(inner - 4, PROMPT_ROWS, focused, this.env.theme);
    const viewport = Math.max(1, height - 6 - field.length);
    const maxScroll = Math.max(0, lines.length - viewport);
    // The offset counts from the bottom, so lines arriving below would push what's being read upward.
    if (this.#scroll > 0 && lines.length > this.#lineCount)
      this.#scroll = Math.min(maxScroll, this.#scroll + lines.length - this.#lineCount);
    this.#lineCount = lines.length;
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
    const right = theme.fg('muted', hint);
    const parts = [
      theme.bold(theme.fg('accent', safeText(this.agent.name))),
      theme.fg(statusColor, `● ${safeText(conversation.status)}`),
      theme.fg('muted', safeText(this.threadId)),
      ...(conversation.traceId ? [theme.fg('muted', `trace ${safeText(conversation.traceId)}`)] : []),
    ];
    // The hints say where the view is; ids give way to them when the line is short.
    while (parts.length > 2 && visibleWidth(parts.join(' · ')) + visibleWidth(right) + 4 > inner) parts.pop();
    const status = statusLine(parts, right, inner);
    const now = Date.now();
    const prompt = promptPanel(field, this.#field.value, inner, focused);
    const content = [
      ...block(lines.slice(Math.max(0, end - viewport), end), viewport),
      this.#notice ? ` ${theme.fg('warning', safeText(this.#notice))}` : '',
      this.#runStartedAt !== undefined ? workingRow(now - this.#runStartedAt, now, '/stop') : '',
      this.#buttonRow(inner),
      ...prompt,
      status,
    ];
    this.#buttons.row = content.length - 2 - prompt.length;
    return content.map(line => ` ${fitLine(line, inner)}`);
  }

  /** What can be done to the thread now, most pressing first. */
  #buttonList(): ThreadButton[] {
    const conversation = this.#conversation;
    const { handlers } = this;
    const approval = conversation.approvals[0];
    return [
      ...(approval
        ? [
            { label: 'Approve', key: 'y', command: `/approve ${approval.id}` },
            { label: 'Decline', key: 'n', command: `/decline ${approval.id}` },
          ]
        : []),
      ...(conversation.activeRunId ? [{ label: 'Stop', command: '/stop' }] : []),
      ...(this.#connected ? [] : [{ label: 'Reconnect', command: '/reconnect' }]),
      ...(handlers.changes ? [{ label: 'Files', command: '/files' }] : []),
      ...(handlers.onTrace ? [{ label: 'Trace', command: '/trace' }] : []),
      ...(handlers.onMemory ? [{ label: 'Memory', command: '/memory' }] : []),
      ...(handlers.onConfig ? [{ label: 'Config', command: '/config' }] : []),
      { label: 'Info', command: '/info' },
    ];
  }

  /**
   * The buttons that fit in `width`, after one column of indent. Their recorded columns are the
   * pane's, which adds a column of its own in front of every line.
   */
  #buttonRow(width: number): string {
    const spans: Array<{ from: number; to: number; command: string }> = [];
    const parts: string[] = [];
    let at = 0;
    // Shaded chips, as Mastra Code shades its tool badges.
    const chip = chalk.bgHex(surfaceShade(1));
    for (const button of this.#buttonList()) {
      const text = ` ${button.label}${button.key ? ` ${button.key}` : ''} `;
      if (1 + at + text.length > width) break;
      const label = theme.fg(this.#busy ? 'dim' : 'text', button.label);
      const key = button.key ? ` ${theme.fg('muted', button.key)}` : '';
      parts.push(chip(` ${label}${key} `));
      spans.push({ from: 2 + at, to: 2 + at + text.length, command: button.command });
      at += text.length + 1;
    }
    this.#buttons.spans = spans;
    return ` ${parts.join(' ')}`;
  }

  #renderFollow(follow: FollowView, inner: number, height: number): string[] {
    const conversation = this.#conversation;
    const name = safeText(this.agent.name);
    const status = statusLine(
      [
        theme.bold(theme.fg('accent', name)),
        theme.fg(conversation.status === 'Running' ? 'accent' : 'muted', `● ${safeText(conversation.status)}`),
        theme.fg('muted', 'files'),
      ],
      theme.fg('muted', `←→ file · ↑↓ scroll · End ${follow.live ? 'stays live' : 'goes live'} · Esc chat`),
      inner,
    );
    return [...follow.render(inner, Math.max(1, height - 1), this.env.theme, name), status].map(
      line => ` ${fitLine(line, inner)}`,
    );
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

function entryLines(
  entry: Entry,
  width: number,
  idle: boolean,
  agentName?: (id: string) => string | undefined,
): string[] {
  // A call still running when no run is: its run ended without a result for it.
  const stopped = idle && entry.tool?.state === 'running';
  const key = `${width}:${getThemeGeneration()}:${stopped}`;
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
        state: stopped ? 'stopped' : entry.tool.state,
        output: entry.tool.output === undefined ? undefined : bound(entry.tool.output),
      },
      width,
    );
  else if (entry.role === 'signal' && entry.signal)
    lines =
      entry.signal.kind === 'state'
        ? stateSignal(entry.signal.tag, bound(entry.text), width)
        : entry.signal.kind === 'notification'
          ? notificationCard(
              entry.signal.from ??
                (entry.signal.fromAgentId
                  ? safeText(agentName?.(entry.signal.fromAgentId) ?? '') || undefined
                  : undefined),
              bound(entry.text),
              width,
            )
          : otherSignal(entry.signal.tag, bound(entry.text), width);
  else if (entry.role === 'error') lines = errorCard(bound(entry.text), width);
  else lines = assistantMessage(bound(entry.text), width);
  rendered.set(entry, { key, lines });
  return lines;
}

/** The conversation as Mastra Code lays out its chat: one blank row between messages and tool calls. */
function transcript(
  conversation: Conversation,
  width: number,
  agentName?: (id: string) => string | undefined,
): string[] {
  if (!conversation.entries.length && !conversation.approvals.length)
    return wrap(
      'Send a message to start the thread. Runs keep going when you switch sections, threads or quit.',
      width - 2,
    ).map(text => CHAT_INDENT_STR + theme.fg('muted', text));
  const waiting = new Set(conversation.approvals.map(call => `tool:${call.id}`));
  const lines: string[] = [];
  const idle = !conversation.activeRunId;
  let quiet = false;
  // Context lines sit together, like Mastra Code's system rows: no blank row between them.
  const add = (block: string[], context = false) => {
    if (!block.length) return;
    if (lines.length && !(context && quiet)) lines.push('');
    lines.push(...block);
    quiet = context;
  };
  for (const entry of conversation.entries) {
    const block = entryLines(entry, width, idle, agentName);
    // The approval card sits directly under the call it asks about.
    add(waiting.has(entry.id) ? [...block, ...approvalPrompt(width)] : block, entry.signal?.kind === 'state');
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
