import { describe, expect, it, vi } from 'vitest';

import type { ProviderStatus } from '../lifecycle';
import { MastraSandbox } from '../sandbox/mastra-sandbox';
import { createRestartSandboxTool } from './restart-sandbox';

class VmSandbox extends MastraSandbox {
  readonly id = 'vm';
  readonly name = 'VmSandbox';
  readonly provider = 'test';
  status: ProviderStatus = 'pending';
  vm = 0;
  restarts: number[] = [];
  destroyed: number[] = [];
  restartError?: unknown;
  restartGate?: Promise<void>;
  /** Calls in the order they started and finished. */
  events: string[] = [];

  constructor() {
    super({ name: 'VmSandbox' });
  }

  async start(): Promise<void> {
    this.vm++;
  }

  async destroy(): Promise<void> {
    this.destroyed.push(this.vm);
  }

  async restart(): Promise<void> {
    this.events.push('restart:start');
    await this.restartGate;
    if (this.restartError) throw this.restartError;
    this.restarts.push(this.vm);
    this.events.push('restart:end');
  }
}

class StatusError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super(`HTTP ${status}`);
  }
}

async function started() {
  const sandbox = new VmSandbox();
  await sandbox._start();
  return sandbox;
}

const run = (sandbox: object, input: { reason: string; recreate?: boolean }, tool = createRestartSandboxTool()) =>
  tool.execute!(input, { workspace: { sandbox } } as never);

describe('createRestartSandboxTool', () => {
  it('reboots the sandbox and keeps it, files and all', async () => {
    const sandbox = await started();

    const result = await run(sandbox, { reason: 'echo ok times out' });

    expect(result).toMatchObject({ restarted: true });
    expect(sandbox.restarts).toEqual([1]);
    expect(sandbox.destroyed).toEqual([]);
    expect(sandbox.status).toBe('running');
  });

  it('replaces the sandbox instead when asked to recreate it', async () => {
    const sandbox = await started();

    const result = await run(sandbox, { reason: 'setup is broken', recreate: true });

    expect(result).toMatchObject({ recreated: true });
    expect(sandbox.restarts).toEqual([]);
    expect(sandbox.destroyed).toEqual([1]);
    expect(sandbox.status).toBe('stopped');
  });

  it('replaces a sandbox that a restart finds already gone', async () => {
    const sandbox = await started();
    sandbox.restartError = new StatusError(410);

    const result = await run(sandbox, { reason: 'hung' });

    expect(result).toMatchObject({ recreated: true, reason: 'The sandbox was already gone, so it was replaced.' });
    expect(sandbox.destroyed).toEqual([1]);
    expect(sandbox.status).toBe('stopped');
  });

  it('keeps the sandbox when a restart fails for another reason', async () => {
    const sandbox = await started();
    sandbox.restartError = new StatusError(502);

    await expect(run(sandbox, { reason: 'hung' })).rejects.toThrow('HTTP 502');
    expect(sandbox.destroyed).toEqual([]);
    expect(sandbox.status).toBe('running');
  });

  it("tells the agent to recreate a sandbox that can't restart, without destroying it", async () => {
    const sandbox = await started();
    Object.defineProperty(sandbox, 'restart', { value: undefined });

    await expect(run(sandbox, { reason: 'hung' })).rejects.toThrow('Call again with recreate: true');
    expect(sandbox.destroyed).toEqual([]);
  });

  it('runs one restart at a time per sandbox', async () => {
    const sandbox = await started();
    let open!: () => void;
    sandbox.restartGate = new Promise(resolve => (open = resolve));
    const tool = createRestartSandboxTool();

    const first = run(sandbox, { reason: 'hung' }, tool);
    const second = run(sandbox, { reason: 'hung' }, tool);
    await vi.waitFor(() => expect(sandbox.events).toEqual(['restart:start']));
    open();
    await Promise.all([first, second]);

    expect(sandbox.events).toEqual(['restart:start', 'restart:end', 'restart:start', 'restart:end']);
  });

  it("uses the host's restart and reset when given", async () => {
    const restart = vi.fn(async () => {
      throw new StatusError(404, 'not_found');
    });
    const reset = vi.fn(async () => {});
    const tool = createRestartSandboxTool({ id: 'factory_restart_sandbox', restart, reset });

    expect(tool.id).toBe('factory_restart_sandbox');
    const result = await tool.execute!({ reason: 'hung' }, {} as never);

    expect(result).toMatchObject({ recreated: true });
    expect(restart).toHaveBeenCalledWith(expect.objectContaining({ reason: 'hung' }));
    expect(reset).toHaveBeenCalledWith(expect.objectContaining({ reason: 'hung' }));
  });

  it('asks a person to approve recreating, not restarting, when the host wants that', async () => {
    const tool = createRestartSandboxTool({ requireApproval: ({ recreate }) => recreate === true });
    const approve = tool.requireApproval as (input: { reason: string; recreate?: boolean }) => boolean;

    expect(approve({ reason: 'hung' })).toBe(false);
    expect(approve({ reason: 'hung', recreate: true })).toBe(true);
    expect(createRestartSandboxTool().requireApproval).toBe(false);
  });
});
