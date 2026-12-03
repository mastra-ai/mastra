/**
 * Every agent run publishes on `agent.stream.<runId>`, listens for aborts on
 * `agent.control.<runId>` and answers on `agent.control.<runId>.ack`. The run's
 * publisher clears all three once the run ends.
 *
 * While clearTopic ignored them, a long-lived process kept a broker socket and
 * a socket file for each of them, for every run it ever served. One such
 * process's `/tmp/mc/<resource>` directory held about 31,300 socket files,
 * growing by 500-1,000 a day.
 *
 * These tests use the real Unix-socket pubsub under a throwaway socket root.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createSignalsPubSub } from '../signals-pubsub.js';

const RUNS = 5;
const RESOURCE = 'sentinel-runs';
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const event = { type: 'test', data: {}, runId: 'run' };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** Short root: unix socket paths are capped at 104 bytes on macOS. */
function createRoot() {
  const rootDir = mkdtempSync('/tmp/mct-');
  cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));
  return rootDir;
}

function runSockets(rootDir: string): string[] {
  return readdirSync(join(rootDir, RESOURCE))
    .filter(name => name.startsWith('agent_stream_') || name.startsWith('agent_control_'))
    .sort();
}

describe.runIf(process.platform !== 'win32')('run topic sockets', () => {
  it('leaves no socket file behind for runs that have ended', async () => {
    const rootDir = createRoot();
    const pubsub = createSignalsPubSub(RESOURCE, { rootDir });
    cleanups.push(() => pubsub.close());

    for (let i = 0; i < RUNS; i++) {
      const runId = randomUUID();
      const topics = [`agent.stream.${runId}`, `agent.control.${runId}`, `agent.control.${runId}.ack`];
      const abortListener = () => {};
      await pubsub.subscribe(topics[1]!, abortListener);
      await pubsub.publish(topics[0]!, event);
      await pubsub.publish(topics[0]!, event);
      await pubsub.publish(topics[2]!, event);
      expect(runSockets(rootDir)).toHaveLength(3);

      await pubsub.unsubscribe(topics[1]!, abortListener);
      for (const topic of topics) await pubsub.clearTopic(topic);
      await waitFor(() => runSockets(rootDir).length === 0, `run ${i + 1}'s sockets to close`);
    }

    expect(runSockets(rootDir)).toEqual([]);
  });

  it('leaves no socket file behind for a process that only observed an ended run', async () => {
    const rootDir = createRoot();
    const observer = createSignalsPubSub(RESOURCE, { rootDir });
    cleanups.push(() => observer.close());

    // An observer never calls clearTopic: only the run's own publisher does.
    const runId = randomUUID();
    const topics = [`agent.stream.${runId}`, `agent.control.${runId}`, `agent.control.${runId}.ack`];
    const onEvent = () => {};
    for (const topic of topics) await observer.subscribe(topic, onEvent);
    expect(runSockets(rootDir)).toHaveLength(3);

    for (const topic of topics) await observer.unsubscribe(topic, onEvent);
    await waitFor(() => runSockets(rootDir).length === 0, "the observer's sockets to close");
  });

  it("still delivers a run's stream to a reader in another process until the run ends", async () => {
    const rootDir = createRoot();
    const runner = createSignalsPubSub(RESOURCE, { rootDir });
    const reader = createSignalsPubSub(RESOURCE, { rootDir });
    cleanups.push(() => runner.close(), () => reader.close());

    const runId = randomUUID();
    const topic = `agent.stream.${runId}`;
    const seen: unknown[] = [];
    const onEvent = (e: unknown) => void seen.push(e);

    // The runner's socket becomes the broker; the reader connects to it.
    await runner.publish(topic, event);
    await reader.subscribe(topic, onEvent);
    await runner.publish(topic, event);
    await runner.publish(topic, event);
    await waitFor(() => seen.length === 2, 'the reader to receive both events');

    await reader.unsubscribe(topic, onEvent);
    await runner.clearTopic(topic);
    expect(runner.getSocket(topic)).toBeUndefined();
  });
});
