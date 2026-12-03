import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { LLMock } from '@copilotkit/aimock';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unstable_dev } from 'wrangler';
import type { Unstable_DevWorker } from 'wrangler';

import { CloudflareDeployer } from './index.js';

const fixture = join(import.meta.dirname, '__tests__', 'fixtures', 'cross-request-init-worker', 'index.ts');
const SINCE_ENDED = 'promise was created by a request that has since ended';

/**
 * The Worker's held setup attempt reports here: the probe sends its headers at once and holds the body. workerd
 * cancels a request's outstanding I/O when the request ends, so the held connection closing tells the test that the
 * Worker request the attempt ran in has ended.
 */
function createProbe() {
  const held = new Set<ServerResponse>();
  const closes: Array<() => void> = [];
  const server: Server = createServer((_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.flushHeaders();
    held.add(res);
    res.on('close', () => {
      if (held.delete(res)) closes.shift()?.();
    });
  });
  return {
    start: () => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)),
    url: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}/probe`,
    nextClose: () => new Promise<void>(resolve => closes.push(resolve)),
    stop: () => {
      for (const res of held) res.end();
      held.clear();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

/**
 * How workerd treats a request awaiting a promise created by a request that has since ended depends on the
 * compatibility date. Before 2024-10-14 the await never settles. From 2024-10-14, when
 * `handle_cross_request_promise_resolution` became the default, it throws, which Mastra answers with a 500.
 * 2025-05-05 is the date the deployer generates. Mastra needs `WeakRef`, which only became the default that day,
 * so the earlier date turns it on.
 */
const deployerFlags = ['nodejs_compat', 'nodejs_compat_populate_process_env'];
const dates = [
  { compatibilityDate: '2024-10-13', compatibilityFlags: [...deployerFlags, 'enable_weak_ref'], staleAwait: 'hangs' },
  { compatibilityDate: '2025-05-05', compatibilityFlags: deployerFlags, staleAwait: 'throws' },
  { compatibilityDate: '2026-11-01', compatibilityFlags: deployerFlags, staleAwait: 'throws' },
] as const;

// Mastra keeps its storage and exporter setup promises for the isolate's lifetime. If the request that started setup
// ends before setup finishes, later requests must run setup themselves instead of awaiting what that request left.
describe.each(dates)(
  'storage setup started by a request that ended, in workerd at $compatibilityDate',
  ({ compatibilityDate, compatibilityFlags, staleAwait }) => {
    const llm = new LLMock({ port: 0 });
    const probe = createProbe();
    const log: string[] = [];
    const cwd = process.cwd();
    let projectDir: string;
    let dev: Unstable_DevWorker;
    let restoreWrites: () => void;

    beforeAll(async () => {
      await llm.start();
      llm.on({ endpoint: 'chat' }, { content: 'hi from aimock' });
      await probe.start();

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
        compatibilityDate,
        compatibilityFlags: [...compatibilityFlags],
        ip: '127.0.0.1',
        port: 0,
        vars: { PROBE_URL: probe.url(), MODEL_URL: `${llm.url.replace(/\/+$/, '')}/v1` },
        logLevel: 'log',
        experimental: { disableExperimentalWarning: true, testMode: true },
      });
    }, 120_000);

    afterAll(async () => {
      restoreWrites?.();
      await dev?.stop();
      process.chdir(cwd);
      await llm.stop();
      await probe.stop();
      await rm(projectDir, { recursive: true, force: true });
    });

    it('serves agent calls after the request that started setup has ended', async () => {
      const generate = () =>
        dev.fetch('/api/agents/support/generate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ messages: 'Hello' }),
        });

      // The first request builds Mastra, which starts storage setup, and responds while that setup is held.
      const firstEnded = probe.nextClose();
      const agents = await dev.fetch('/api/agents');
      expect(agents.status, await agents.clone().text()).toBe(200);
      await firstEnded;

      // Awaiting the held setup would never settle at this date, so give up on the response after a while.
      const response =
        staleAwait === 'hangs'
          ? await Promise.race([
              generate(),
              sleep(15_000).then(() => {
                throw new Error('the agent call hung waiting on setup started by the ended request');
              }),
            ])
          : await generate();
      expect(response.status, await response.clone().text()).toBe(200);

      const second = await generate();
      expect(second.status, await second.clone().text()).toBe(200);

      expect(log.join('')).not.toContain(SINCE_ENDED);
    }, 60_000);
  },
);
