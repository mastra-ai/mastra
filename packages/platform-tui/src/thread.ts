import { randomUUID } from 'node:crypto';
import type { PlatformAgent, PlatformThreadSubscription } from '@mastra/platform';
import wrapAnsi from 'wrap-ansi';
import { composer } from './components/chrome.js';
import { isKey } from './components/keys.js';
import { Screen } from './components/screen.js';
import type { Env } from './components/screen.js';
import { block, fitLine, paint, withBackground } from './components/style.js';
import { TextField } from './components/text-field.js';
import { accumulate, describeError, emptyConversation, safeText } from './conversation.js';
import type { Conversation } from './conversation.js';
import type { TraceLink } from './navigation.js';
import type { Theme } from './theme.js';

const help =
  '/help · /info · /trace · /rename Name · /instructions Text · /model provider/model · /approve toolCallId · /decline toolCallId · /stop · /reconnect · /delete agentId';

export interface ThreadHandlers {
  onDraft: (draft: string) => void;
  onSent: () => void;
  onDeleted: () => void;
  onTrace?: (link: Omit<TraceLink, 'id'>) => void;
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
  readonly #field: TextField;

  constructor(
    env: Env,
    private readonly agent: PlatformAgent,
    private readonly resourceId: string,
    readonly threadId: string,
    draft: string,
    private readonly handlers: ThreadHandlers,
  ) {
    super(env);
    this.#field = new TextField({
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
                      args: safeText(JSON.stringify(call.args) ?? ''),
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
        this.#notice = `${describeError(error)} · /reconnect to retry`;
        this.changed();
      });
      return () => {
        disposed = true;
        stream?.unsubscribe();
      };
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
          this.#notice = 'This conversation has no runs to trace yet.';
        else if (!handlers.onTrace) this.#notice = 'Traces are not available here.';
        else handlers.onTrace({ threadId, traceId: conversation.traceId, runId: conversation.lastRunId });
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
      } else if (text.startsWith('/rename ')) {
        await agent.update({ name: text.slice(8).trim() });
        if (!this.disposed) {
          this.#notice = 'Agent renamed.';
          handlers.onSent();
        }
      } else if (text.startsWith('/instructions ')) {
        await agent.update({ instructions: text.slice(14).trim() });
        this.#notice = 'Instructions updated.';
      } else if (text.startsWith('/model ')) {
        await agent.update({ model: text.slice(7).trim() });
        this.#notice = 'Model updated.';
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
    const { theme } = this.env;
    const conversation = this.#conversation;
    const inner = width - 2;
    const lines: Line[] = this.#detail
      ? wrap(this.#detail, inner - 2).map(text => ({ text }))
      : transcript(conversation, this.agent.name, inner - 2, theme);
    const viewport = Math.max(1, height - 8);
    const maxScroll = Math.max(0, lines.length - viewport);
    this.#viewport = viewport;
    this.#maxScroll = maxScroll;
    const offset = Math.min(this.#scroll, maxScroll);
    const end = Math.max(viewport, lines.length - offset);
    const statusColor =
      conversation.status === 'Ready'
        ? theme.success
        : conversation.status === 'Running'
          ? theme.accent
          : conversation.status === 'Approval required'
            ? theme.warning
            : conversation.status === 'Run failed'
              ? theme.error
              : this.#connected
                ? theme.secondary
                : theme.muted;
    const body = lines.slice(Math.max(0, end - viewport), end).map(line => {
      const text = paint(line.text, { color: line.color ?? theme.text, bold: line.bold });
      return line.background ? withBackground(text, line.background) : text;
    });
    const scrollHint =
      (offset ? `${offset} lines below · ` : '') +
      'PgUp/PgDn scroll' +
      (conversation.hasMore ? ' · Showing latest 100 stored messages' : '') +
      (this.#detail ? ' · Esc closes details' : '');
    const content = [
      fitLine(
        paint(safeText(this.agent.name), { color: theme.text, bold: true }) +
          paint(` · ${safeText(this.threadId)}`, { color: theme.muted }),
        inner,
      ),
      fitLine(
        paint(`● ${safeText(conversation.status)}`, { color: statusColor }) +
          (conversation.traceId ? paint(` · trace ${safeText(conversation.traceId)}`, { color: theme.muted }) : ''),
        inner,
      ),
      '',
      ...block(body, viewport),
      fitLine(paint(scrollHint, { color: theme.muted }), inner),
      fitLine(paint(safeText(this.#notice), { color: theme.warning }), inner),
    ];
    const field = this.#busy
      ? paint('Sending…', { color: theme.muted })
      : this.#field.render(inner - 4, focused, theme);
    return [...content, ...composer(theme, inner, focused, field)].map(line => ` ${line}`);
  }
}

interface Line {
  text: string;
  color?: string;
  background?: string;
  bold?: boolean;
}

// Remote text is untrusted and can be arbitrarily long: cap it before wrapping.
const maxEntryCharacters = 20_000;
const maxLines = 5_000;

function wrap(text: string, width: number): string[] {
  const bounded =
    text.length > maxEntryCharacters
      ? `${text.slice(0, maxEntryCharacters)}\n… truncated ${text.length - maxEntryCharacters} characters`
      : text;
  return wrapAnsi(safeText(bounded), Math.max(1, width), { hard: true, trim: false }).split('\n');
}

function transcript(conversation: Conversation, agentName: string, width: number, theme: Theme): Line[] {
  if (!conversation.entries.length && !conversation.approvals.length)
    return [
      { text: 'Start a conversation. Runs continue when you switch sections, threads or exit.', color: theme.muted },
    ];
  const lines: Line[] = [];
  for (const entry of conversation.entries) {
    if (lines.length) lines.push({ text: '' });
    if (entry.role === 'user') {
      // Shaded like Mastra Code's user message panel.
      for (const text of wrap(entry.text, width - 2))
        lines.push({ text: ` ${text.padEnd(width - 2)} `, color: theme.text, background: theme.userBackground });
    } else if (entry.role === 'tool') {
      for (const text of wrap(`⚙ ${entry.text}`, width - 2))
        lines.push({ text: ` ${text.padEnd(width - 2)} `, color: theme.secondary, background: theme.toolBackground });
    } else {
      lines.push({
        text: entry.role === 'assistant' ? safeText(agentName) : safeText(entry.role),
        color: theme.accent,
        bold: true,
      });
      for (const text of wrap(entry.text, width)) lines.push({ text });
    }
  }
  for (const call of conversation.approvals) {
    lines.push({ text: '' });
    lines.push({ text: `APPROVAL REQUIRED: ${safeText(call.name)}`, color: theme.warning, bold: true });
    for (const text of wrap(call.args, width)) lines.push({ text, color: theme.secondary });
    lines.push({ text: `/approve ${safeText(call.id)}  or  /decline ${safeText(call.id)}`, color: theme.warning });
  }
  return lines.length > maxLines
    ? [{ text: `… ${lines.length - maxLines} earlier lines hidden`, color: theme.muted }, ...lines.slice(-maxLines)]
    : lines;
}
