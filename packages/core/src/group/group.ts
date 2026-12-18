import type { Agent } from '../agent';
import type { Classifier } from '../classifier';
import { GroupChannels } from './channels';
import type { GroupChannelsConfig } from './channels';
import { Conversation } from './conversation';
import { routers } from './routing';
import type { Router, RouterSpec, StopCondition } from './routing';
import { isStoredReplyCheck } from './should-reply';
import { stores } from './storage';
import type { Location } from './storage';
import type { Participants } from './types';
export class Group {
  readonly id: string;
  readonly name: string;
  #channels?: GroupChannels;
  #participants: Participants;
  #router?: Router;
  #stopWhen?: StopCondition | StopCondition[];
  #backgroundTasks?: boolean;
  /** The stored form of the router, when it was given as a spec. */
  readonly routerSpec?: RouterSpec;
  constructor(
    {
      id,
      name,
      participants,
      channels,
      router,
      stopWhen,
      backgroundTasks,
    }: {
      id?: string;
      name?: string;
      participants: Participants;
      channels?: GroupChannelsConfig | GroupChannels;
      /** A router function, or a spec such as `{ type: 'roundRobin' }` that can be stored. */
      router?: Router | RouterSpec;
      stopWhen?: StopCondition | StopCondition[];
      /** Run assigned tasks in the background, so the conversation takes new posts while assignees work. */
      backgroundTasks?: boolean;
    },
    private readonly location?: Location & {
      resolveAgent?: (id: string) => Promise<Agent>;
      resolveClassifier?: (id: string) => Classifier;
    },
  ) {
    this.id = id ?? crypto.randomUUID();
    this.name = name ?? this.id;
    if (typeof router === 'object') this.routerSpec = router;
    this.#router = typeof router === 'object' ? routers.from(router, location?.resolveAgent) : router;
    this.#stopWhen = stopWhen;
    this.#backgroundTasks = backgroundTasks;
    this.#channels = channels instanceof GroupChannels || !channels ? channels : new GroupChannels(channels);
    this.#participants = Object.fromEntries(
      Object.entries(participants).map(([key, value]) => [key, 'agent' in value ? { ...value } : value]),
    );
    new Conversation({ participants: this.#participants });
  }
  scoped(location: Location & { resolveClassifier?: (id: string) => Classifier }) {
    return new Group(
      {
        id: this.id,
        name: this.name,
        participants: this.#participants,
        channels: this.channels,
        router: this.routerSpec ?? this.#router,
        stopWhen: this.#stopWhen,
        backgroundTasks: this.#backgroundTasks,
      },
      location,
    );
  }
  get channels() {
    return this.#channels;
  }
  /** Replaces the group's channel bridge, keeping adapters already configured unless overridden. */
  setChannels(config: GroupChannelsConfig) {
    const existing = this.#channels?.config;
    this.#channels = new GroupChannels({
      ...existing,
      ...config,
      adapters: { ...existing?.adapters, ...config.adapters },
    });
    return this.#channels;
  }
  /** Participants keyed by handle, referencing each agent by id. */
  get participants() {
    return Object.fromEntries(
      Object.entries(this.#participants).map(([handle, value]) =>
        'agent' in value
          ? [
              handle,
              {
                id: value.agent.id,
                ...(value.participation && { participation: value.participation }),
                ...(value.shouldReply && isStoredReplyCheck(value.shouldReply) && { shouldReply: value.shouldReply }),
              },
            ]
          : [handle, { id: value.id }],
      ),
    );
  }
  get handles() {
    return Object.keys(this.#participants);
  }
  async createConversation({ title, id }: { title?: string; id?: string } = {}) {
    const config = {
      participants: this.#participants,
      router: this.#router,
      stopWhen: this.#stopWhen,
      backgroundTasks: this.#backgroundTasks,
      groupId: this.id,
      resolveClassifier: this.location?.resolveClassifier,
      title,
      id,
    };
    return this.location ? Conversation.create({ ...config, ...this.location }) : new Conversation(config);
  }
  async getConversation(id: string) {
    if (!this.location) throw new Error('Conversation not found');
    const room = await Conversation.load({
      ...this.location,
      participants: this.#participants,
      router: this.#router,
      stopWhen: this.#stopWhen,
      backgroundTasks: this.#backgroundTasks,
      id,
    });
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
