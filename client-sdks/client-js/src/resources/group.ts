import type { Body, RouteResponse } from '../route-types.generated.js';
import type { ClientOptions, GroupConversationEvent, GroupMessageStreamEvent } from '../types';
import { createRecordSeparatorJsonTransform } from '../utils/stream-transforms';
import { BaseResource } from './base';

export class Group extends BaseResource {
  private readonly path: string;
  constructor(
    options: ClientOptions,
    readonly id: string,
  ) {
    super(options);
    this.path = `/groups/${encodeURIComponent(id)}`;
  }

  details(): Promise<RouteResponse<'GET /groups/:groupId'>> {
    return this.request(this.path);
  }

  listConversations(): Promise<RouteResponse<'GET /groups/:groupId/conversations'>> {
    return this.request(`${this.path}/conversations`);
  }

  getConversation(id: string) {
    return new GroupConversation(this.options, this.id, id);
  }

  async createConversation(body: Body<'POST /groups/:groupId/conversations'>) {
    const room = await this.request<RouteResponse<'POST /groups/:groupId/conversations'>>(
      `${this.path}/conversations`,
      { method: 'POST', body },
    );
    return this.getConversation(room.id);
  }
}

export class GroupConversation extends BaseResource {
  private readonly path: string;
  constructor(
    options: ClientOptions,
    private readonly groupId: string,
    readonly id: string,
  ) {
    super(options);
    this.path = `/groups/${encodeURIComponent(groupId)}/conversations/${encodeURIComponent(id)}`;
  }

  details(): Promise<RouteResponse<'GET /groups/:groupId/conversations/:conversationId'>> {
    return this.request(this.path);
  }

  async branch(body: Body<'POST /groups/:groupId/conversations/:conversationId/branches'>) {
    const room = await this.request<RouteResponse<'POST /groups/:groupId/conversations/:conversationId/branches'>>(
      `${this.path}/branches`,
      { method: 'POST', body },
    );
    return new GroupConversation(this.options, this.groupId, room.id);
  }

  public send(
    body: Body<'POST /groups/:groupId/conversations/:conversationId/messages'>,
    signal?: AbortSignal,
  ): Promise<RouteResponse<'POST /groups/:groupId/conversations/:conversationId/messages'>> {
    return this.request(`${this.path}/messages`, { method: 'POST', body, signal });
  }

  public post(
    body: Body<'POST /groups/:groupId/conversations/:conversationId/posts'>,
    signal?: AbortSignal,
  ): Promise<RouteResponse<'POST /groups/:groupId/conversations/:conversationId/posts'>> {
    return this.request(`${this.path}/posts`, { method: 'POST', body, signal });
  }

  /** Continues an exchange interrupted by a crash or failure. Replies arrive on `subscribe()`. */
  public resume(
    signal?: AbortSignal,
  ): Promise<RouteResponse<'POST /groups/:groupId/conversations/:conversationId/resume'>> {
    return this.request(`${this.path}/resume`, { method: 'POST', signal });
  }

  public async subscribe(signal?: AbortSignal): Promise<ReadableStream<GroupConversationEvent>> {
    const response: Response = await this.request(`${this.path}/events`, { method: 'GET', stream: true, signal });
    if (!response.ok || !response.body) throw new Error(`Failed to subscribe to conversation: ${response.status}`);
    return response.body.pipeThrough(createRecordSeparatorJsonTransform<GroupConversationEvent>());
  }

  public async stream(
    body: Body<'POST /groups/:groupId/conversations/:conversationId/messages/stream'>,
    signal?: AbortSignal,
  ): Promise<ReadableStream<GroupMessageStreamEvent>> {
    const response: Response = await this.request(`${this.path}/messages/stream`, {
      method: 'POST',
      body,
      signal,
      stream: true,
    });
    if (!response.ok) throw new Error(`Failed to stream group message: ${response.statusText}`);
    if (!response.body) throw new Error('Response body is null');
    return response.body.pipeThrough(createRecordSeparatorJsonTransform<GroupMessageStreamEvent>());
  }

  listTasks(): Promise<RouteResponse<'GET /groups/:groupId/conversations/:conversationId/tasks'>> {
    return this.request(`${this.path}/tasks`);
  }

  createTask(
    body: Body<'POST /groups/:groupId/conversations/:conversationId/tasks'>,
  ): Promise<RouteResponse<'POST /groups/:groupId/conversations/:conversationId/tasks'>> {
    return this.request(`${this.path}/tasks`, { method: 'POST', body });
  }

  updateTask({
    taskId,
    ...body
  }: { taskId: string } & Body<'PATCH /groups/:groupId/conversations/:conversationId/tasks/:taskId'>): Promise<
    RouteResponse<'PATCH /groups/:groupId/conversations/:conversationId/tasks/:taskId'>
  > {
    return this.request(`${this.path}/tasks/${encodeURIComponent(taskId)}`, { method: 'PATCH', body });
  }
}
