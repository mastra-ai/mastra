import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { LLMock } from '@copilotkit/aimock';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unstable_dev } from 'wrangler';
import type { Unstable_DevWorker } from 'wrangler';

import { CloudflareDeployer } from './index.js';

const fixture = join(import.meta.dirname, '__tests__', 'fixtures', 'hand-written-entry-worker', 'index.ts');
const SINCE_ENDED = 'promise was created by a request that has since ended';

/**
 * A gate the Worker's storage setup waits on. Each setup attempt is one held request; `open()` answers them all.
 * A held request whose connection closes before the gate opens belongs to a Worker request that has ended:
 * workerd cancels a request's outstanding I/O when the request ends.
 */
function createGate() {
  const held = new Set<ServerResponse>();
  let opened = false;
  const arrivals: Array<() => void> = [];
  const closes: Array<() => void> = [];
  const server: Server = createServer((_req: IncomingMessage, res: ServerResponse) => {
    if (opened) return void res.end('open');
    held.add(res);
    res.on('close', () => {
      if (held.delete(res)) closes.shift()?.();
    });
    arrivals.shift()?.();
  });
  return {
    server,
    start: () => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)),
    url: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}/gate`,
    nextArrival: () => new Promise<void>(resolve => arrivals.push(resolve)),
    nextAbandoned: () => new Promise<void>(resolve => closes.push(resolve)),
    open: () => {
      opened = true;
      for (const res of held) {
        held.delete(res);
        res.end('open');
      }
    },
    stop: () => new Promise(resolve => server.close(resolve)),
  };
}

// On Workers a promise created by one request can't be awaited by another once the first has ended. Mastra keeps
// its storage and exporter setup promises for the isolate's lifetime, so if the request that started setup ends
// before setup finishes, later requests must start setup again instead of awaiting the dead promise.
describe('storage setup started by a request that ended, in workerd', () => {
  const llm = new LLMock({ port: 0 });
  const gate = createGate();
  const log: string[] = [];
  const cwd = process.cwd();
  let projectDir: string;
  let dev: Unstable_DevWorker;
  let restoreWrites: () => void;

  beforeAll(async () => {
    await llm.start();
    llm.on({ endpoint: 'chat' }, { content: 'hi from aimock' });
    await gate.start();

    // Capture the Worker's log, which Wrangler forwards to this process.
    const stdout = process.stdout.write.bind(process.stdout);
    const stderr = process.stderr.write.bind(process.stderr);
    const capture =
      (write: typeof stdout): typeof stdout =>
      (chunk: string | Uint8Array, ...rest: any[]) => {
        log.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
        return write(chunk, ...rest);
      };
    process.stdout.write = capture(stdout);
    process.stderr.write = capture(stderr);
    restoreWrites = () => {
      process.stdout.write = stdout;
      process.stderr.write = stderr;
    };

    // The Wrangler configuration the deployer generates, with its module aliases, around a hand-written entry.
    projectDir = await mkdtemp(join(import.meta.dirname, '..', '.workerd-test-'));
    const outputDir = join(projectDir, '.mastra');
    await mkdir(join(outputDir, 'output'), { recursive: true });
    await new CloudflareDeployer({ name: 'cross-request-init' }).writeFiles(outputDir);
    const worker = join(outputDir, 'output', 'hand-written-entry.ts');
    await copyFile(fixture, worker);

    process.chdir(projectDir);
    dev = await unstable_dev(worker, {
      config: join(projectDir, 'wrangler.jsonc'),
      ip: '127.0.0.1',
      port: 0,
      vars: { GATE_URL: gate.url(), MODEL_URL: `${llm.url.replace(/\/+$/, '')}/v1` },
      logLevel: 'log',
      experimental: { disableExperimentalWarning: true, testMode: true },
    });
  }, 120_000);

  afterAll(async () => {
    restoreWrites?.();
    await dev?.stop();
    process.chdir(cwd);
    await llm.stop();
    await gate.stop();
    await rm(projectDir, { recursive: true, force: true });
  });

  it('serves agent calls after the request that started setup has ended', async () => {
    const generate = () =>
      dev.fetch('/api/agents/support/generate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: 'Hello' }),
      });

    // The first request builds Mastra, which starts storage setup, and responds while setup is held.
    const setupStarted = gate.nextArrival();
    const firstEnded = gate.nextAbandoned();
    const agents = await dev.fetch('/api/agents');
    expect(agents.status, await agents.clone().text()).toBe(200);
    await setupStarted;
    await firstEnded;

    // A later request needs storage while setup is still held. It must start setup again rather than
    // await the promise the ended request left behind.
    const retried = gate.nextArrival();
    const pending = generate();
    const settledFirst = await Promise.race([
      retried.then(() => 'retried' as const),
      pending.then(() => 'responded' as const),
    ]);
    gate.open();

    const response = await pending;
    expect(response.status, `${settledFirst}: ${await response.clone().text()}`).toBe(200);

    const second = await generate();
    expect(second.status, await second.clone().text()).toBe(200);

    expect(log.join('')).not.toContain(SINCE_ENDED);
  }, 60_000);
});
