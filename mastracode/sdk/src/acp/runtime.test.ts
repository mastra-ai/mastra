import { describe, expect, it, vi } from 'vitest';
import { createMastraCode } from '../index.js';
import { loadSettings, resolveDefaultThinkingLevel } from '../onboarding/settings.js';
import { createAcpSession } from './runtime.js';

vi.mock('../onboarding/settings.js', () => ({
  loadSettings: vi.fn(() => ({ preferences: { subagentsEnabled: false } })),
  resolveDefaultThinkingLevel: vi.fn(() => ({ level: 'medium' })),
}));

vi.mock('../index.js', () => ({ createMastraCode: vi.fn() }));

function bootResult() {
  const session = {
    mode: { get: vi.fn(() => 'build') },
    state: { get: vi.fn(() => ({})) },
  };
  return {
    session,
    controller: { listModes: () => [{ id: 'build' }] },
    mcpManager: { initInBackground: vi.fn().mockResolvedValue({ failed: [] }) },
    shutdown: vi.fn().mockResolvedValue(undefined),
  };
}

describe('ACP runtime factory', () => {
  it('rejects legacy SSE servers before starting a runtime', async () => {
    vi.mocked(createMastraCode).mockClear();
    await expect(
      createAcpSession({
        cwd: '/project',
        mcpServers: [{ name: 'legacy', type: 'sse', url: 'https://example.com/sse', headers: [] }],
      }),
    ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining('SSE') });
    expect(createMastraCode).not.toHaveBeenCalled();
  });

  it('reads defaults once while observing live mode and session reasoning changes', async () => {
    vi.mocked(loadSettings).mockClear();
    vi.mocked(resolveDefaultThinkingLevel).mockClear();
    const boot = bootResult();
    vi.mocked(createMastraCode).mockResolvedValueOnce(boot as never);
    const runtime = await createAcpSession({ cwd: '/project', mcpServers: [] });
    expect(runtime.getThinkingLevel?.()).toBe('medium');
    boot.session.mode.get.mockReturnValue('plan');
    expect(runtime.getThinkingLevel?.()).toBe('medium');
    expect(loadSettings).toHaveBeenCalledOnce();
    expect(resolveDefaultThinkingLevel).toHaveBeenLastCalledWith({ preferences: { subagentsEnabled: false } }, 'plan');
    boot.session.state.get.mockReturnValue({ thinkingLevel: 'high' });
    expect(runtime.getThinkingLevel?.()).toBe('high');
    expect(resolveDefaultThinkingLevel).toHaveBeenCalledTimes(2);
    await runtime.cleanup?.();
  });

  it('registers the built-in subagents when the subagentsEnabled setting is on', async () => {
    vi.mocked(loadSettings).mockReturnValueOnce({ preferences: { subagentsEnabled: true } } as never);
    vi.mocked(createMastraCode).mockResolvedValueOnce(bootResult() as never);
    await createAcpSession({ cwd: '/project', mcpServers: [] });
    const { subagents } = vi.mocked(createMastraCode).mock.lastCall![0]!;
    expect(subagents?.map(agent => agent.id)).toEqual(['explore', 'plan', 'execute']);
  });

  it('tells the agent that plan approval does not start a goal', async () => {
    vi.mocked(createMastraCode).mockResolvedValueOnce(bootResult() as never);
    await createAcpSession({ cwd: '/project', mcpServers: [] });
    expect(createMastraCode).toHaveBeenLastCalledWith(expect.objectContaining({ planApprovalStartsGoal: false }));
  });

  it('preserves co-author configuration when booting a session', async () => {
    const boot = bootResult();
    vi.mocked(createMastraCode).mockResolvedValueOnce(boot as never);
    const coAuthor = { name: 'ACP Test', email: 'acp@example.com' };
    await createAcpSession({ cwd: '/project', mcpServers: [] }, { coAuthor });
    expect(createMastraCode).toHaveBeenLastCalledWith(expect.objectContaining({ coAuthor }));
  });
  it('leaves process signals to the ACP server instead of the MCP client', async () => {
    const boot = bootResult();
    vi.mocked(createMastraCode).mockResolvedValueOnce(boot as never);
    await createAcpSession({ cwd: '/project', mcpServers: [] });
    expect(createMastraCode).toHaveBeenLastCalledWith(expect.objectContaining({ mcpProcessHooks: false }));
  });
  it('boots in the requested cwd with client MCP servers and uses the wired session', async () => {
    const boot = bootResult();
    vi.mocked(createMastraCode).mockResolvedValueOnce(boot as never);
    const runtime = await createAcpSession({
      cwd: '/project/subdirectory',
      mcpServers: [
        { name: 'local', command: '/mcp', args: ['serve'], env: [{ name: 'TEST_VALUE', value: 'example' }] },
        {
          name: 'remote',
          type: 'http',
          url: 'https://example.com/mcp',
          headers: [{ name: 'X-Test', value: 'example' }],
        },
      ],
    });
    expect(createMastraCode).toHaveBeenCalledWith(
      expect.objectContaining({
        disableEnvFile: true,
        cwd: '/project/subdirectory',
        initialState: {
          projectPath: '/project/subdirectory',
          yolo: false,
          permissionRules: {
            categories: { read: 'allow', edit: 'ask', execute: 'ask', mcp: 'ask' },
            tools: { ask_user: 'deny' },
          },
        },
        disabledTools: ['ask_user'],
        subagents: [],
        mcpServers: {
          local: { command: '/mcp', args: ['serve'], env: { TEST_VALUE: 'example' }, cwd: '/project/subdirectory' },
          remote: { url: 'https://example.com/mcp', headers: { 'X-Test': 'example' } },
        },
      }),
    );
    expect(boot.mcpManager.initInBackground).toHaveBeenCalledTimes(1);
    expect(runtime.session).toBe(boot.session);
    expect(runtime.modes).toEqual([{ id: 'build' }]);
    await runtime.cleanup?.();
    // ACP's dispose has a shared 10-second cap, so a stalled dispatch gets two seconds.
    expect(boot.shutdown).toHaveBeenCalledWith({ notificationDispatchTimeoutMs: 2_000 });
  });

  it('reports client MCP connection failures and cleans up the failed runtime', async () => {
    const boot = bootResult();
    boot.mcpManager.initInBackground.mockResolvedValueOnce({
      failed: [{ name: 'broken', error: 'command not found' }],
    } as never);
    vi.mocked(createMastraCode).mockResolvedValueOnce(boot as never);
    await expect(
      createAcpSession({
        cwd: '/project',
        mcpServers: [{ name: 'broken', command: '/missing-command', args: [], env: [] }],
      }),
    ).rejects.toMatchObject({ code: -32603, message: expect.stringContaining('broken: command not found') });
    expect(boot.shutdown).toHaveBeenCalledOnce();
  });

  it('rejects duplicate client MCP server names instead of overwriting one', async () => {
    await expect(
      createAcpSession({
        cwd: '/project',
        mcpServers: [
          { name: 'duplicate', command: '/one', args: [], env: [] },
          { name: 'duplicate', command: '/two', args: [], env: [] },
        ],
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('preserves a thrown MCP initialization error and shuts the runtime down', async () => {
    const boot = bootResult();
    const startupError = new Error('MCP startup failed');
    boot.mcpManager.initInBackground.mockRejectedValueOnce(startupError);
    vi.mocked(createMastraCode).mockResolvedValueOnce(boot as never);
    await expect(createAcpSession({ cwd: '/project', mcpServers: [] })).rejects.toBe(startupError);
    expect(boot.shutdown).toHaveBeenCalledOnce();
  });

  it('preserves the MCP initialization error when shutdown fails', async () => {
    const boot = bootResult();
    const cleanupError = new AggregateError([new Error('storage close failed')], 'shutdown failed');
    boot.mcpManager.initInBackground.mockResolvedValueOnce({
      failed: [{ name: 'broken', error: 'command not found' }],
    } as never);
    boot.shutdown.mockRejectedValueOnce(cleanupError);
    vi.mocked(createMastraCode).mockResolvedValueOnce(boot as never);
    await expect(
      createAcpSession({
        cwd: '/project',
        mcpServers: [{ name: 'broken', command: '/missing-command', args: [], env: [] }],
      }),
    ).rejects.toMatchObject({
      code: -32603,
      message: expect.stringContaining('broken: command not found'),
      cause: expect.objectContaining({ errors: [cleanupError] }),
    });
  });
});
