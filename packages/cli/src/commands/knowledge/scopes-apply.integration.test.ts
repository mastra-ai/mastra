import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mastraCli } from '../platform/__fixtures__/platform-api.js';

const apiUrl = process.env.KNOWLEDGE_TEST_API_URL;
const instanceId = process.env.MASTRA_KNOWLEDGE_INSTANCE_ID;
const token = process.env.KNOWLEDGE_TEST_ORG_API_KEY;
const PACKAGE = fileURLToPath(new URL('../../..', import.meta.url));

const module = (role: string, priorities = `['normal', 'high']`) => `
import { defineKnowledgeConfig } from '@mastra/core/knowledge';
import { z } from 'zod';
export const ticket = z.strictObject({
  subject: z.string(),
  priority: z.enum(${priorities}).describe('Support priority'),
  urgent: z.boolean().optional(),
});
export const knowledge = defineKnowledgeConfig({
  scopes: {
    'clitest:$teamId': { access: [{ principal: 'self', role: '${role}' }, { principal: 'org:$orgId', role: 'none' }] },
  },
  propertySchemas: { clitest: { strict: true, types: { ticket } } },
});
`;

// Needs a Knowledge service to run against, as the PlatformKnowledge parity test does.
describe.runIf(apiUrl && instanceId && token)('applying defineKnowledgeConfig() to hosted Knowledge', () => {
  let cli: Awaited<ReturnType<typeof mastraCli>>;
  const write = (text: string) => writeFile(join(cli.cwd, 'knowledge.scopes.ts'), text);
  const apply = async (...args: string[]) => {
    const result = await cli.run(['knowledge', 'scopes', 'apply', '--app', 'cli-test', '--yes', '--json', ...args]);
    return { ...result, body: result.stdout ? JSON.parse(result.stdout) : undefined };
  };
  beforeAll(async () => {
    cli = await mastraCli('http://127.0.0.1:1');
    Object.assign(cli.env, {
      MASTRA_API_TOKEN: token,
      MASTRA_KNOWLEDGE_API_URL: apiUrl,
      MASTRA_KNOWLEDGE_INSTANCE_ID: instanceId,
    });
    await writeFile(join(cli.cwd, 'package.json'), '{"name":"app","type":"module"}');
    await mkdir(join(cli.cwd, 'node_modules/@mastra'), { recursive: true });
    for (const name of ['@mastra/core', 'zod'])
      await symlink(join(PACKAGE, 'node_modules', name), join(cli.cwd, 'node_modules', name));
  });
  afterAll(() => cli?.cleanup());

  it('adds, repeats, narrows, refuses, rolls back and releases', async () => {
    await write(module('editor'));
    const added = await apply();
    expect(added.body, added.stderr).toMatchObject({ applied: true, refused: [] });
    expect(added.body.changes.map((change: { action: string }) => change.action)).toEqual(['add', 'add']);
    expect(
      (await cli.run(['knowledge', 'scopes', 'apply', '--app', 'cli-test', '--generate', 'editor.json'])).exitCode,
    ).toBe(0);
    expect((await apply()).body).toMatchObject({ applied: false, changes: [] });

    // The order choices are written in is not a change.
    await write(module('editor', `['high', 'normal']`));
    expect((await apply()).body).toMatchObject({ applied: false, changes: [] });

    await write(module('viewer'));
    const narrowed = await apply();
    expect(narrowed.body, narrowed.stderr).toMatchObject({
      applied: true,
      configVersion: added.body.configVersion + 1,
      changes: [{ action: 'change', lines: ['self: editor → viewer'] }],
      warning: expect.stringContaining('narrower rules'),
    });

    await write(module('viewer', `['normal', 'high', 'low']`));
    const changed = await apply();
    expect(changed.exitCode).toBe(1);
    expect(changed.body.refused).toMatchObject([
      { reason: 'changed-schema', message: 'clitest.ticket: use a new schema name for now' },
    ]);

    const widening = await apply('--artifact', 'editor.json', '--rollback');
    expect(widening.exitCode).toBe(1);
    expect(widening.body).toMatchObject({ applied: false, refused: [{ reason: 'widens' }] });

    await write(`export const knowledge = { scopes: {}, propertySchemas: {} };`);
    const released = await apply();
    expect(released.body, released.stderr).toMatchObject({ applied: true, refused: [] });
    expect(released.body.changes.map((change: { action: string }) => change.action)).toEqual(['release', 'release']);

    await write(module('viewer'));
    const restored = await apply();
    expect(restored.body, restored.stderr).toMatchObject({
      applied: true,
      changes: [{ action: 'return' }, { action: 'return' }],
      refused: [],
    });
  }, 180_000);
});
