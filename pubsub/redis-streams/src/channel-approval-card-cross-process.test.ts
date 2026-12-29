import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createClient } from 'redis';
import type { RedisClientType } from 'redis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { killProcess, PACKAGE_DIR, REDIS_URL, spawnFixture, waitForLine } from '../test-fixtures/harness';
import type { ManagedProcess } from '../test-fixtures/harness';

const ENTRY = resolve(PACKAGE_DIR, 'test-fixtures/channel-approval-card.entry.ts');
const POSTGRES = process.env.POSTGRES_CONNECTION_STRING ?? 'postgresql://postgres:postgres@localhost:5436/postgres';

type Message = { id: string; role: string; text: string; deleted: boolean };

/**
 * COR-1796, on real Redis and Postgres: process `a` reads the run's stream and posts the tool's running
 * card; process `b` runs the tool step, posts the approval card and receives the click. Once the run ends,
 * every card in the thread shows what happened, and none is left on running.
 */
describe('a Slack approval card answered on another process', () => {
  let redis: RedisClientType;
  let workers: ManagedProcess[] = [];

  beforeAll(async () => {
    redis = createClient({ url: REDIS_URL });
    await redis.connect();
  });
  afterAll(() => redis.quit());
  afterEach(async () => {
    await Promise.all(workers.map(w => killProcess(w)));
    workers = [];
  });

  async function run(env: { ACTION: string; STREAMING?: string; TOOL_FAILS?: string; CACHE?: string }) {
    const prefix = `approval-card-${randomUUID()}`;
    const shared = {
      REDIS_URL,
      POSTGRES_CONNECTION_STRING: POSTGRES,
      SCHEMA: `approval_card_${randomUUID().slice(0, 8)}`,
      KEY_PREFIX: prefix,
      ...env,
    };
    const a = spawnFixture({ entry: ENTRY, label: 'a', env: { ...shared, ROLE: 'a' } });
    workers.push(a);
    await waitForLine(a, 'ready:', 30_000);
    const b = spawnFixture({ entry: ENTRY, label: 'b', env: { ...shared, ROLE: 'b' } });
    workers.push(b);
    try {
      await Promise.all([waitForLine(a, 'done:', 60_000), waitForLine(b, 'done:', 60_000)]);
    } catch (error) {
      const thread = await redis.hGetAll(`${prefix}:slack:text`);
      throw new Error(
        `${error}\n--- a ---\n${a.stdout}${a.stderr}\n--- b ---\n${b.stdout}${b.stderr}\n--- thread ---\n${JSON.stringify(thread, null, 1)}`,
      );
    }

    const slack = `${prefix}:slack`;
    const [list, texts, deletes, card] = await Promise.all([
      redis.lRange(slack, 0, -1),
      redis.hGetAll(`${slack}:text`),
      redis.lRange(`${slack}:deleted`, 0, -1),
      redis.get(`${prefix}:card`),
    ]);
    const deleted = new Set(deletes.map(entry => JSON.parse(entry).id as string));
    const thread: Message[] = list.map(entry => {
      const { id, role } = JSON.parse(entry);
      return { id, role, text: texts[id]!, deleted: deleted.has(id) };
    });
    return {
      thread,
      visible: thread.filter(m => !m.deleted),
      card: thread.find(m => m.id === card)!,
      running: thread.find(m => m.role === 'a' && m.text.includes('deploy') && m.id !== card),
      deployedOn: [...a.stdout, ...b.stdout].join('').match(/deployed-on:(\w)/g) ?? [],
    };
  }

  for (const streaming of [false, true]) {
    const display = streaming ? 'streaming' : 'static';
    const STREAMING = streaming ? '1' : '0';

    it(`approved and completed, ${display} display`, async () => {
      const { card, running, visible, deployedOn } = await run({ ACTION: 'tool_approve', STREAMING });
      expect(card.role).toBe('b');
      expect(running?.role).toBe('a');
      expect(deployedOn).toEqual(['deployed-on:b']);
      expect(card.deleted).toBe(false);
      expect(card.text).toContain('deployed');
      expect(running!.deleted).toBe(true);
      expect(visible.filter(m => m.text.includes('⋯'))).toEqual([]);
    }, 90_000);

    it(`approved and failed, ${display} display`, async () => {
      const { card, running, visible } = await run({ ACTION: 'tool_approve', STREAMING, TOOL_FAILS: '1' });
      expect(card.role).toBe('b');
      expect(card.deleted).toBe(false);
      expect(card.text).toContain('deploy failed');
      expect(running!.deleted).toBe(true);
      expect(visible.filter(m => m.text.includes('⋯'))).toEqual([]);
    }, 90_000);

    it(`denied, ${display} display`, async () => {
      const { card, running, visible, deployedOn } = await run({ ACTION: 'tool_deny', STREAMING });
      expect(deployedOn).toEqual([]);
      expect(card.deleted).toBe(false);
      expect(card.text).toContain('alice');
      expect(card.text).not.toContain('tool_approve:');
      expect(running!.deleted).toBe(true);
      expect(visible.filter(m => m.text.includes('⋯'))).toEqual([]);
    }, 90_000);
  }

  // Without a shared cache, `b` can't learn the card `a` posted, so it stays on running.
  it('leaves the running card when the server cache is per process', async () => {
    const { card, running, visible } = await run({ ACTION: 'tool_approve', CACHE: 'local' });
    expect(card.text).toContain('deployed');
    expect(running!.deleted).toBe(false);
    expect(visible.filter(m => m.text.includes('⋯')).map(m => m.id)).toEqual([running!.id]);
  }, 90_000);
});
