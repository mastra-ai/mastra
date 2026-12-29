import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@valkey/valkey-glide';
import { expect, it, vi } from 'vitest';
import { ValkeyStreamsPubSub } from './index';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Route GLIDE's native (Rust core) warnings into a temp file. The logger is
 * process-global, so the previous config is restored on `stop()`.
 */
function captureNativeWarnings() {
  const dir = mkdtempSync(join(tmpdir(), 'glide-warn-'));
  Logger.setLoggerConfig('warn', join(dir, 'capture'));
  return {
    stop(): string[] {
      Logger.setLoggerConfig('warn');
      return readdirSync(dir)
        .flatMap(file => readFileSync(join(dir, file), 'utf8').split('\n'))
        .filter(line => line.length > 0);
    },
  };
}

// Regression for mastra-ai/mastra#31465. With a long block the reader sits in
// XREADGROUP when the last subscriber leaves. The reader used to be closed
// before its read returned while a concurrent clearTopic deleted the stream, so
// the server woke the blocked read with NOGROUP, which GLIDE logs itself.
it('drains the last fan-out member before clearTopic deletes, leaving no NOGROUP', async () => {
  const capture = captureNativeWarnings();
  const pubsub = new ValkeyStreamsPubSub({
    url: process.env.VALKEY_URL ?? 'valkey://localhost:6381',
    keyPrefix: `native-warnings-${randomUUID()}`,
    blockMs: 30_000,
  });
  try {
    // Without this control, a suppressed native logger would pass the test too.
    const control = `glide-capture-control-${randomUUID()}`;
    Logger.log('warn', 'native-warnings-test', control);

    const cb = vi.fn();
    await pubsub.subscribe('topic', cb, { startFrom: 'latest' });
    // Let the reader issue its blocking XREADGROUP.
    await sleep(400);
    await Promise.all([pubsub.unsubscribe('topic', cb), pubsub.clearTopic('topic')]);
    await sleep(600);

    const lines = capture.stop();
    expect(lines.some(line => line.includes(control))).toBe(true);
    expect(lines.filter(line => /NOGROUP/i.test(line))).toEqual([]);
  } finally {
    capture.stop();
    await pubsub.close();
  }
});
