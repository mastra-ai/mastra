import type { Adapter, Chat, Message, Thread } from 'chat';
import { getChatModule } from '../channels/chat-lazy';
import { MastraStateAdapter } from '../channels/state-adapter';
import type { Mastra } from '../mastra';
import type { ApiRoute } from '../server/types';
import type { Conversation } from './conversation';
import type { Group } from './group';

export type GroupChannelsConfig = {
  adapters: Record<string, Adapter>;
  /** Storage scope for conversations started from a channel. Defaults to `group:<groupId>`. */
  resourceId?: (thread: Thread) => string;
  /** Bot display name the platform mentions. */
  userName?: string;
};

/**
 * Bridges a Group to chat platforms. Each platform thread becomes one group
 * conversation: human messages are posted into it and agent messages are posted back.
 */
export class GroupChannels {
  readonly adapters: Record<string, Adapter>;
  #config: GroupChannelsConfig;
  #chat?: Chat;
  #init?: Promise<void>;
  #rooms = new Map<string, Promise<Conversation>>();

  constructor(config: GroupChannelsConfig) {
    this.#config = config;
    this.adapters = config.adapters;
  }

  get config() {
    return this.#config;
  }

  get sdk() {
    return this.#chat;
  }

  initialize(mastra: Mastra, group: Group) {
    this.#init ??= this.#start(mastra, group);
    return this.#init;
  }

  async #start(mastra: Mastra, group: Group) {
    const storage = mastra.getStorage();
    const memory = storage && (await storage.getStore('memory'));
    if (!storage || !memory) throw new Error('Group channels require storage on the Mastra instance');
    const { Chat } = await getChatModule();
    const chat = new Chat({
      adapters: this.adapters,
      state: new MastraStateAdapter(memory, () => `group:${group.id}`),
      userName: this.#config.userName ?? group.name,
      concurrency: { strategy: 'concurrent' },
      logger: 'silent',
    });
    const handle = async (thread: Thread, message: Message) => {
      if (message.author.isMe || message.author.isBot || !message.text.trim()) return;
      const room = await this.#room(group, storage, thread);
      await room.post({ sender: message.author.userName || message.author.fullName || 'user', content: message.text });
    };
    chat.onNewMention(async (thread, message) => {
      await thread.subscribe();
      await handle(thread, message);
    });
    chat.onSubscribedMessage(handle);
    this.#chat = chat;
  }

  #room(group: Group, storage: NonNullable<ReturnType<Mastra['getStorage']>>, thread: Thread) {
    const id = `${group.id}:${thread.id}`;
    let room = this.#rooms.get(id);
    if (!room) {
      const resourceId = this.#config.resourceId?.(thread) ?? `group:${group.id}`;
      const scoped = group.scoped({ storage, resourceId });
      room = scoped
        .getConversation(id)
        .catch(() => scoped.createConversation({ id, title: thread.id }))
        .then(conversation => {
          conversation.subscribe(event => {
            if (event.type !== 'message.created' || event.message.role !== 'agent') return;
            void this.#send(conversation, thread, event.message.sender, event.message.content).catch(() => {});
          });
          return conversation;
        });
      room.catch(() => this.#rooms.delete(id));
      this.#rooms.set(id, room);
    }
    return room;
  }

  /**
   * Slack can post as a custom name and avatar from one bot (`chat:write.customize`); other platforms get a name prefix.
   * The avatar comes from the agent's `metadata.avatarUrl` when it is a public http(s) URL Slack can fetch.
   */
  async #send(conversation: Conversation, thread: Thread, handle: string, content: string) {
    const adapter = thread.adapter as Adapter & {
      webClient?: { chat: { postMessage(args: Record<string, unknown>): Promise<unknown> } };
      decodeThreadId(id: string): { channel?: string; threadTs?: string } | unknown;
    };
    if (adapter.name === 'slack' && adapter.webClient) {
      const { channel, threadTs } = adapter.decodeThreadId(thread.id) as { channel: string; threadTs?: string };
      const avatarUrl = (await conversation.getAgent(handle)?.getMetadata())?.avatarUrl;
      const icon = typeof avatarUrl === 'string' && /^https?:\/\//.test(avatarUrl) ? avatarUrl : undefined;
      await adapter.webClient.chat.postMessage({
        channel,
        thread_ts: threadTs || undefined,
        text: content,
        username: handle,
        ...(icon && { icon_url: icon }),
      });
      return;
    }
    await thread.post(`*${handle}*: ${content}`);
  }

  getWebhookRoutes(group: Group): ApiRoute[] {
    return Object.keys(this.adapters).map(platform => ({
      path: `/groups/${group.id}/channels/${platform}/webhook`,
      method: 'POST',
      requiresAuth: false,
      _mastraInternal: true,
      createHandler: async () => async c => this.handleWebhookEvent(platform, c.req.raw),
    }));
  }

  /** Routes a verified platform webhook into the group. Channel providers that own their routes call this directly. */
  async handleWebhookEvent(
    platform: string,
    request: Request,
    options?: { waitUntil?: (task: Promise<unknown>) => void },
  ): Promise<Response> {
    await this.#init?.catch(() => {});
    const webhook = (this.#chat as any)?.webhooks?.[platform] as
      | ((request: Request, options?: { waitUntil?: (task: Promise<unknown>) => void }) => Promise<Response>)
      | undefined;
    if (!webhook) return Response.json({ error: `Group channels not ready for ${platform}` }, { status: 503 });
    return webhook(request, options);
  }
}
