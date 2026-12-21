import { EventEmitter } from 'node:events';
import type { Task } from '@mastra/core/a2a';
import { describe, expect, it, vi } from 'vitest';
import { DefaultPushNotificationSender } from './push-notification-sender';
import { InMemoryPushNotificationStore } from './push-notification-store';

const { httpsRequest } = vi.hoisted(() => ({ httpsRequest: vi.fn() }));

vi.mock('node:https', async importOriginal => ({
  ...(await importOriginal<typeof import('node:https')>()),
  request: httpsRequest,
}));

const task: Task = {
  id: 'task-1',
  contextId: 'context-1',
  kind: 'task',
  status: { state: 'completed', timestamp: '2025-05-08T11:47:38.458Z', message: undefined },
  artifacts: [],
  metadata: undefined,
};

describe('DefaultPushNotificationSender without an injected fetch', () => {
  it('sends to the unbracketed IPv6 address with the original host and servername', async () => {
    httpsRequest.mockImplementation((_options: unknown, onResponse: (response: EventEmitter) => void) => {
      const request = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      request.destroy = () => {};
      request.end = () => {
        const response = Object.assign(new EventEmitter(), {
          statusCode: 202,
          statusMessage: 'Accepted',
          resume: () => {},
        });
        onResponse(response);
        response.emit('end');
      };
      return request;
    });

    const store = new InMemoryPushNotificationStore();
    const sender = new DefaultPushNotificationSender(store, {
      lookup: vi.fn().mockResolvedValue([{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }]) as any,
    });
    store.set({
      agentId: 'test-agent',
      config: { taskId: task.id, pushNotificationConfig: { url: 'https://example.com/webhook' } },
    });

    const logger = { error: vi.fn() } as any;
    await sender.sendNotifications({ agentId: 'test-agent', task, logger });

    expect(logger.error).not.toHaveBeenCalled();
    expect(httpsRequest).toHaveBeenCalledTimes(1);
    const options = httpsRequest.mock.calls[0]![0];
    expect(options.hostname).toBe('2606:2800:220:1:248:1893:25c8:1946');
    expect(options.headers.host).toBe('example.com');
    expect(options.servername).toBe('example.com');
  });
});
