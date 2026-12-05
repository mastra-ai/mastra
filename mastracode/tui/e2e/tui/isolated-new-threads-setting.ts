import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { detectProject } from '@mastra/code-sdk/utils/project';

import { selectMenuRow } from './menu-navigation.js';
import type { McE2eScenario } from './types.js';

// An earlier project thread, created before the setting was turned on.
const EARLIER_THREAD_ID = 'thread-mc-e2e-isolated-earlier';
const PROMPT = 'Reply with the isolated thread phrase.';

let appDataDir: string | undefined;
let dbPath: string | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readThreadMetadata(sql: string, ...params: string[]): Record<string, unknown> | undefined {
  assert.ok(dbPath, 'prepare records the database path');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row: unknown = db.prepare(sql).get(...params);
    if (row === undefined) return undefined;
    const raw = isRecord(row) ? row.metadata : undefined;
    if (raw === null) return {};
    const metadata: unknown = typeof raw === 'string' ? JSON.parse(raw) : undefined;
    if (!isRecord(metadata)) throw new Error(`Thread metadata is not an object: ${String(raw)}`);
    return metadata;
  } finally {
    db.close();
  }
}

export const isolatedNewThreadsSettingScenario: McE2eScenario = {
  name: 'isolated-new-threads-setting',
  description:
    'Turn on "New threads: isolated memory" in /settings and check the next new thread is stored as isolated.',
  testName: 'stores the next new thread with isolated memory after the setting is turned on',
  useOpenAIModel: true,
  aimockFixture: 'isolated-new-threads-setting.json',
  prepare(context) {
    appDataDir = context.appDataDir;
    dbPath = context.dbPath;
    const project = detectProject(context.projectDir);
    const now = new Date('2026-06-06T15:30:00.000Z').toISOString();
    const db = new DatabaseSync(context.dbPath);
    try {
      db.prepare(
        'insert into mastra_threads (id, resourceId, title, metadata, createdAt, updatedAt) values (?, ?, ?, ?, ?, ?)',
      ).run(
        EARLIER_THREAD_ID,
        project.resourceId,
        'E2E earlier project thread',
        JSON.stringify({ projectPath: project.rootPath }),
        now,
        now,
      );
    } finally {
      db.close();
    }
  },
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    await runtime.waitForScreenText(/Mastra Code|Build|Plan|Fast|Type|Press|>/i, terminal);
    assert.ok(appDataDir, 'prepare records the app data directory');
    const readSettings = () => JSON.parse(readFileSync(join(appDataDir!, 'settings.json'), 'utf8'));
    assert.notEqual(readSettings().preferences?.isolatedNewThreads, true, 'the setting starts off');

    terminal.submit('/settings');
    await selectMenuRow(terminal, /New threads: isolated memory/i);
    await runtime.waitForScreenText(/Observations and recall stay inside each new thread/i, terminal);
    // On is the first option; the submenu opens on Off.
    terminal.write('\x1b[A');
    terminal.write('\r');
    await runtime.waitForScreenText(/New threads: isolated memory\s+On/i, terminal);
    assert.equal(readSettings().preferences.isolatedNewThreads, true, 'the setting is saved');
    terminal.write('\x1b');
    await runtime.waitForScreenText(/^\s*New threads: isolated memory\s*$/im, terminal);

    terminal.submit('/new');
    await runtime.sleep(500);
    terminal.submit(PROMPT);
    await runtime.waitForScreenText(/MC isolated thread response/, terminal, 15_000);
    runtime.printScreen('after isolated thread prompt', terminal);

    const isolated = readThreadMetadata(
      `select json(metadata) as metadata from mastra_threads
       where id in (select thread_id from mastra_messages where content like ?)`,
      `%${PROMPT}%`,
    );
    assert.ok(isolated, 'the prompt went to a stored thread');
    assert.equal(isolated.memoryScope, 'thread', 'the new thread is stored with isolated memory');

    const earlier = readThreadMetadata(
      'select json(metadata) as metadata from mastra_threads where id = ?',
      EARLIER_THREAD_ID,
    );
    assert.ok(earlier, 'the earlier thread is still stored');
    assert.equal(earlier.memoryScope, undefined, 'turning the setting on leaves earlier threads alone');

    terminal.keyCtrlC();
  },
};
