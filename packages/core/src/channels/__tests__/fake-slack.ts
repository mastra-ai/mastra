import type { Message } from 'chat';
import type { AgentChannels } from '../agent-channels';

/**
 * An in-memory Slack workspace for tests. Adapters made with `workspace.adapter(label)` all
 * write to the same workspace, so several Mastra instances (an API and its workers) can share
 * one Slack and a test can assert on what a user would actually see.
 */

export type FakeSlackMessage = {
  id: string;
  threadId: string;
  /** Who wrote it: a user name, or the label of the adapter (instance) that posted it. */
  author: string;
  isBot: boolean;
  text: string;
  edits: number;
  deleted: boolean;
};

export type FakeSlackOp = { op: 'post' | 'edit' | 'delete'; by: string; id: string; text?: string };

const PLATFORM = 'slack';

/** Flattens any postable message (string, markdown, raw, ast, card) into the text a user would read. */
export function postableText(message: unknown): string {
  if (typeof message === 'string') return message;
  if (!message || typeof message !== 'object') return '';
  const m = message as Record<string, unknown>;
  if (typeof m.markdown === 'string') return m.markdown;
  if (typeof m.raw === 'string') return m.raw;
  if (typeof m.fallbackText === 'string' && !m.card) return m.fallbackText;
  const parts: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    const n = node as Record<string, unknown>;
    for (const key of ['title', 'content', 'value', 'text', 'label']) {
      if (typeof n[key] === 'string') parts.push(n[key] as string);
    }
    for (const key of ['card', 'ast', 'children']) if (key in n) walk(n[key]);
  };
  walk(m);
  return parts.join(' ');
}

export class FakeSlack {
  readonly messages: FakeSlackMessage[] = [];
  readonly ops: FakeSlackOp[] = [];
  #next = 0;

  readonly channelId = 'C0001';
  threadId(ts = '1700000000.000100') {
    return `${PLATFORM}:${this.channelId}:${ts}`;
  }

  /** Bot messages a user sees in the thread, in post order, after edits and deletes. */
  transcript(threadId: string) {
    return this.messages.filter(m => m.threadId === threadId && m.isBot && !m.deleted).map(m => m.text);
  }

  /** A readable log of every write, for failure messages. */
  log() {
    return this.ops.map(o => `${o.by} ${o.op} ${o.id}${o.text === undefined ? '' : `: ${o.text}`}`).join('\n');
  }

  #write(by: string, threadId: string, text: string, isBot: boolean) {
    const message: FakeSlackMessage = {
      id: `${by}-${++this.#next}`,
      threadId,
      author: by,
      isBot,
      text,
      edits: 0,
      deleted: false,
    };
    this.messages.push(message);
    return message;
  }

  #find(id: string) {
    const message = this.messages.find(m => m.id === id);
    if (!message) throw new Error(`fake slack: no message ${id}`);
    return message;
  }

  /** A Chat SDK adapter bound to this workspace. `label` names the instance in the log. */
  adapter(label: string) {
    const workspace = this;
    return {
      name: PLATFORM,
      userName: 'Bot',
      botUserId: 'UBOT',
      async initialize() {},
      async handleWebhook() {
        return new Response('ok');
      },
      async postMessage(threadId: string, message: unknown) {
        const text = postableText(message);
        const posted = workspace.#write(label, threadId, text, true);
        workspace.ops.push({ op: 'post', by: label, id: posted.id, text });
        return { id: posted.id, threadId, raw: { ts: posted.id } };
      },
      async editMessage(threadId: string, id: string, message: unknown) {
        const text = postableText(message);
        const edited = workspace.#find(id);
        edited.text = text;
        edited.edits++;
        workspace.ops.push({ op: 'edit', by: label, id, text });
        return { id, threadId, raw: { ts: id } };
      },
      async deleteMessage(_threadId: string, id: string) {
        workspace.#find(id).deleted = true;
        workspace.ops.push({ op: 'delete', by: label, id });
      },
      async addReaction() {},
      async removeReaction() {},
      async startTyping() {},
      async fetchMessages(threadId: string) {
        return { messages: workspace.messages.filter(m => m.threadId === threadId && !m.deleted).map(toChatMessage) };
      },
      async fetchThread(threadId: string) {
        return { id: threadId, channelId: workspace.channelId, isDM: false, metadata: {} };
      },
      encodeThreadId: (data: { channel: string; threadTs: string }) => `${PLATFORM}:${data.channel}:${data.threadTs}`,
      decodeThreadId: (id: string) => {
        const [, channel, threadTs] = id.split(':');
        return { channel, threadTs };
      },
      channelIdFromThreadId: (id: string) => id.split(':').slice(0, 2).join(':'),
      renderFormatted: (t: unknown) => postableText(t),
      parseMessage: (raw: unknown) => raw,
    } as any;
  }

  /**
   * A user posts `text` in `threadId`. Delivered through `channels` (the instance that owns the
   * webhook, i.e. the API) the way a real Slack event would be. Resolves once the SDK accepted it.
   */
  async say(channels: AgentChannels, adapter: unknown, threadId: string, text: string, user = 'alice') {
    const posted = this.#write(user, threadId, text, false);
    const sdk = channels.sdk as unknown as {
      processMessage(adapter: unknown, threadId: string, message: Message): Promise<void>;
    };
    await sdk.processMessage(adapter, threadId, toChatMessage(posted));
    return posted;
  }
}

function toChatMessage(m: FakeSlackMessage): Message {
  return {
    id: m.id,
    threadId: m.threadId,
    text: m.text,
    formatted: { type: 'root', children: [] },
    raw: {},
    attachments: [],
    author: {
      userId: m.isBot ? 'UBOT' : `U-${m.author}`,
      userName: m.author,
      fullName: m.author,
      isBot: m.isBot,
      isMe: m.isBot,
    },
    metadata: { dateSent: new Date(), edited: m.edits > 0 },
  } as unknown as Message;
}
