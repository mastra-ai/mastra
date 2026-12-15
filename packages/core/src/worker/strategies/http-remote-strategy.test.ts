import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockStore } from '../../storage/mock';
import { createStep, createWorkflow } from '../../workflows/evented';

/**
 * A split deployment: the orchestration worker sends each step to the server's
 * step-execution endpoint. `respond` answers the nth request (starting at 1).
 */
async function stepServer(respond: (request: number) => { status: number; body: unknown }) {
  let requests = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const { status, body } = respond(++requests);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())));
  vi.stubEnv('MASTRA_STEP_EXECUTION_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`);
  return { requests: () => requests };
}

const succeeded = () => {
  const now = Date.now();
  return {
    status: 200,
    body: { status: 'success', output: { done: true }, payload: {}, startedAt: now, endedAt: now },
  };
};

async function runWorkflow(id: string) {
  const step = createStep({
    id: 'remote',
    inputSchema: z.object({}),
    outputSchema: z.object({ done: z.boolean() }),
    execute: async () => ({ done: true }),
  });
  const workflow = createWorkflow({ id, inputSchema: z.object({}), outputSchema: z.object({ done: z.boolean() }) })
    .then(step)
    .commit();
  const mastra = new Mastra({
    workflows: { [id]: workflow },
    storage: new MockStore(),
    pubsub: new EventEmitterPubSub(),
    logger: false,
  });
  await mastra.startWorkers();
  onTestFinished(() => mastra.stopWorkers());
  const run = await workflow.createRun();
  return Promise.race([
    run.start({ inputData: {} }),
    new Promise<'HANG'>(resolve => setTimeout(() => resolve('HANG'), 5_000)),
  ]);
}

describe('HttpRemoteStrategy step requests the server rejects', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([400, 413, 422])('fails the run after one request when the server answers %i', async status => {
    const server = await stepServer(() => ({ status, body: { error: 'rejected' } }));

    const result = await runWorkflow(`remote-rejected-${status}`);

    expect(result).not.toBe('HANG');
    expect((result as any).status).toBe('failed');
    expect((result as any).error?.message).toContain(`status ${status}`);
    expect(server.requests()).toBe(1);
  });

  it('retries the step when the server is briefly unavailable', async () => {
    const server = await stepServer(request =>
      request <= 2 ? { status: 503, body: { error: 'unavailable' } } : succeeded(),
    );

    const result = await runWorkflow('remote-unavailable');

    expect(result).not.toBe('HANG');
    expect((result as any).status).toBe('success');
    expect((result as any).result).toEqual({ done: true });
    expect(server.requests()).toBe(3);
  });
});
