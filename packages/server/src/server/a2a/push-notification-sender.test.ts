import type { Task } from '@mastra/core/a2a';
import { describe, expect, it, vi } from 'vitest';
import { DefaultPushNotificationSender } from './push-notification-sender';
import { InMemoryPushNotificationStore } from './push-notification-store';

const task: Task = {
  id: 'task-1',
  contextId: 'context-1',
  kind: 'task',
  status: {
    state: 'completed',
    timestamp: '2025-05-08T11:47:38.458Z',
    message: undefined,
  },
  artifacts: [],
  metadata: undefined,
};

describe('DefaultPushNotificationSender', () => {
  it('rejects loopback notification targets before fetch', async () => {
    const store = new InMemoryPushNotificationStore();
    const fetchMock = vi.fn();
    const sender = new DefaultPushNotificationSender(store, {
      fetch: fetchMock,
    });

    store.set({
      agentId: 'test-agent',
      config: {
        taskId: task.id,
        pushNotificationConfig: {
          url: 'http://localhost:9999/webhook',
        },
      },
    });

    const logger = { error: vi.fn() } as any;
    await sender.sendNotifications({
      agentId: 'test-agent',
      task,
      logger,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith('Failed to deliver A2A push notification', expect.any(Error));
  });

  it('rejects hostnames that resolve to private addresses', async () => {
    const store = new InMemoryPushNotificationStore();
    const fetchMock = vi.fn();
    const sender = new DefaultPushNotificationSender(store, {
      fetch: fetchMock,
      lookup: vi.fn().mockResolvedValue([{ address: '10.0.0.5', family: 4 }]),
    });

    store.set({
      agentId: 'test-agent',
      config: {
        taskId: task.id,
        pushNotificationConfig: {
          url: 'https://example.com/webhook',
        },
      },
    });

    const logger = { error: vi.fn() } as any;
    await sender.sendNotifications({
      agentId: 'test-agent',
      task,
      logger,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith('Failed to deliver A2A push notification', expect.any(Error));
  });

  it('pins delivery to the validated IP while preserving the original host header', async () => {
    const store = new InMemoryPushNotificationStore();
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    const sender = new DefaultPushNotificationSender(store, {
      fetch: fetchMock,
      lookup: vi.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
    });

    store.set({
      agentId: 'test-agent',
      config: {
        taskId: task.id,
        pushNotificationConfig: {
          url: 'https://example.com/webhook',
        },
      },
    });

    await sender.sendNotifications({
      agentId: 'test-agent',
      task,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://93.184.216.34/webhook',
      expect.objectContaining({
        method: 'POST',
        headers: expect.any(Headers),
      }),
    );

    const [, requestInit] = fetchMock.mock.calls[0]!;
    expect((requestInit!.headers as Headers).get('host')).toBe('example.com');
  });

  it.each(['0.0.0.0', '0.1.2.3', '100.64.0.1', '192.0.0.8', '198.18.0.1', '224.0.0.1', '255.255.255.255'])(
    'rejects the reserved IPv4 address %s',
    async address => {
      const store = new InMemoryPushNotificationStore();
      const fetchMock = vi.fn();
      const sender = new DefaultPushNotificationSender(store, { fetch: fetchMock });

      store.set({
        agentId: 'test-agent',
        config: { taskId: task.id, pushNotificationConfig: { url: `http://${address}:8080/webhook` } },
      });

      const logger = { error: vi.fn() } as any;
      await sender.sendNotifications({ agentId: 'test-agent', task, logger });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith('Failed to deliver A2A push notification', expect.any(Error));
    },
  );

  it.each([
    { address: '0.0.0.0', family: 4 },
    { address: '100.100.100.200', family: 4 },
    { address: '::', family: 6 },
    { address: '::ffff:127.0.0.1', family: 6 },
    { address: '::ffff:a9fe:a9fe', family: 6 },
    { address: 'ff02::1', family: 6 },
    { address: '64:ff9b::a00:5', family: 6 },
    { address: '64:ff9b:1::a00:1', family: 6 },
    { address: '::127.0.0.1', family: 6 },
    { address: '2002:7f00:1::', family: 6 },
    { address: 'fec0::1', family: 6 },
  ])('rejects hostnames that resolve to $address', async resolved => {
    const store = new InMemoryPushNotificationStore();
    const fetchMock = vi.fn();
    const sender = new DefaultPushNotificationSender(store, {
      fetch: fetchMock,
      lookup: vi.fn().mockResolvedValue([resolved]),
    });

    store.set({
      agentId: 'test-agent',
      config: { taskId: task.id, pushNotificationConfig: { url: 'https://example.com/webhook' } },
    });

    const logger = { error: vi.fn() } as any;
    await sender.sendNotifications({ agentId: 'test-agent', task, logger });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith('Failed to deliver A2A push notification', expect.any(Error));
  });

  it('pins delivery to a resolved public IPv6 address', async () => {
    const store = new InMemoryPushNotificationStore();
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    const sender = new DefaultPushNotificationSender(store, {
      fetch: fetchMock,
      lookup: vi.fn().mockResolvedValue([{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }]),
    });

    store.set({
      agentId: 'test-agent',
      config: { taskId: task.id, pushNotificationConfig: { url: 'https://example.com/webhook' } },
    });

    await sender.sendNotifications({ agentId: 'test-agent', task });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('https://[2606:2800:220:1:248:1893:25c8:1946]/webhook');
  });

  it.each([
    { address: '64:ff9b::808:808', family: 6 },
    { address: '2002:808:808::1', family: 6 },
  ])('allows NAT64 and 6to4 addresses that embed a public IPv4 address ($address)', async resolved => {
    const store = new InMemoryPushNotificationStore();
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    const sender = new DefaultPushNotificationSender(store, {
      fetch: fetchMock,
      lookup: vi.fn().mockResolvedValue([resolved]),
    });

    store.set({
      agentId: 'test-agent',
      config: { taskId: task.id, pushNotificationConfig: { url: 'https://example.com/webhook' } },
    });

    await sender.sendNotifications({ agentId: 'test-agent', task });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
