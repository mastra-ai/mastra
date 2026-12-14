import type { Agent } from '../agent';
import { Conversation } from './conversation';
import { stores } from './storage';
import type { Location } from './storage';
import type { Participants } from './types';
export class Group {
  readonly id: string;
  readonly name: string;
  #participants: Participants;
  constructor(
    { id, name, participants }: { id?: string; name?: string; participants: Participants },
    private readonly location?: Location & { resolveAgent?: (id: string) => Promise<Agent> },
  ) {
    this.id = id ?? crypto.randomUUID();
    this.name = name ?? this.id;
    this.#participants = Object.fromEntries(
      Object.entries(participants).map(([key, value]) => [key, 'agent' in value ? { ...value } : value]),
    );
    new Conversation({ participants: this.#participants });
  }
  scoped(location: Location) {
    return new Group({ id: this.id, name: this.name, participants: this.#participants }, location);
  }
  get members() {
    return Object.keys(this.#participants);
  }
  async createConversation({ title }: { title?: string } = {}) {
    const config = { participants: this.#participants, groupId: this.id, title };
    return this.location ? Conversation.create({ ...config, ...this.location }) : new Conversation(config);
  }
  async getConversation(id: string) {
    if (!this.location) throw new Error('Conversation not found');
    const room = await Conversation.load({ ...this.location, participants: this.#participants, id });
    if (room.groupId !== this.id) throw new Error('Conversation not found');
    return room;
  }
  async listConversations() {
    if (!this.location) return [];
    const { memory } = await stores(this.location);
    const { threads } = await memory.listThreads({
      filter: { resourceId: this.location.resourceId, metadata: { kind: 'conversation', groupId: this.id } },
      perPage: false,
    });
    return threads
      .filter(t => t.resourceId === this.location?.resourceId && t.metadata?.groupId === this.id)
      .map(t => ({
        id: t.id,
        title: t.title,
        parentThreadId: typeof t.metadata?.parentThreadId === 'string' ? t.metadata.parentThreadId : undefined,
        parentMessageId: typeof t.metadata?.parentMessageId === 'string' ? t.metadata.parentMessageId : undefined,
        createdAt: new Date(t.createdAt),
        updatedAt: new Date(t.updatedAt),
      }))
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  }
}
