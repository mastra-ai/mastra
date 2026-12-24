import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mastraCli } from '../platform/__fixtures__/platform-api.js';

const PACKAGE = fileURLToPath(new URL('../../..', import.meta.url));
const MODULE = `
import { defineKnowledgeConfig } from '@mastra/core/knowledge';
import { z } from 'zod';
export const ticket = z.strictObject({ subject: z.string(), urgent: z.boolean().optional() });
export const knowledge = defineKnowledgeConfig({
  scopes: { 'team:$teamId': { access: [{ principal: 'self', role: 'viewer' }] } },
  propertySchemas: { support: { strict: true, types: { ticket } } },
});
`;
const ADDED = {
  configVersion: 4,
  previewId: 'kcd_4_abc',
  changes: [
    { path: 'scopes.team:$teamId', action: 'add', lines: ['self: viewer'] },
    { path: 'propertySchemas.support', action: 'add', lines: ['ticket: subject string'] },
  ],
  refused: [],
};
const UNCHANGED = { ...ADDED, changes: [] };
const APPLIED = { ...ADDED, previewId: undefined, configVersion: 5, changed: true };
const WIDENS = { path: 'scopes.docs:$id', reason: 'widens', message: 'This rollback could restore access.' };
const WARNING = 'New requests and runs use the narrower rules.';

type Reply = { status?: number; body: unknown } | 'drop';
let cli: Awaited<ReturnType<typeof mastraCli>>;
let requests: { url: string; token?: string; input: any }[];
let replies: Reply[];
let server: ReturnType<typeof createServer>;

const file = async (name: string, text: string) => {
  await mkdir(dirname(join(cli.cwd, name)), { recursive: true });
  await writeFile(join(cli.cwd, name), text);
};
const answers = (...results: unknown[]) => (replies = results.map(result => ({ body: { result } })));
const apply = (...args: string[]) =>
  cli.run(['knowledge', 'scopes', 'apply', '--app', 'support', '--instance', 'ki_1', ...args]);
const operations = () => requests.map(({ url }) => url.split('/').pop());

beforeEach(async () => {
  requests = [];
  replies = [];
  server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    requests.push({ url: req.url!, token: req.headers.authorization, input: JSON.parse(text).input });
    const reply = replies.shift() ?? { status: 500, body: { detail: 'Unexpected request' } };
    if (reply === 'drop') return void req.socket.destroy();
    res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cli = await mastraCli('http://127.0.0.1:1');
  cli.env.MASTRA_API_TOKEN = 'org-key';
  cli.env.NO_COLOR = '1';
  cli.env.MASTRA_KNOWLEDGE_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await file('package.json', '{"name":"app","type":"module"}');
  await mkdir(join(cli.cwd, 'node_modules/@mastra'), { recursive: true });
  for (const name of ['@mastra/core', 'zod'])
    await symlink(join(PACKAGE, 'node_modules', name), join(cli.cwd, 'node_modules', name));
  await file('src/mastra/knowledge.scopes.ts', MODULE);
});
afterEach(async () => {
  await cli.cleanup();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

describe('mastra knowledge scopes apply', () => {
  it('previews the whole set, then applies exactly that preview', async () => {
    answers(ADDED, APPLIED);
    const result = await apply('--yes');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(operations()).toEqual(['previewCodeDefinitions', 'applyCodeDefinitions']);
    const [preview, applied] = requests;
    expect(preview).toMatchObject({
      url: '/v1/knowledge/ki_1/operations/previewCodeDefinitions',
      token: 'Bearer org-key',
      input: {
        source: 'support',
        rollback: false,
        scopes: { 'team:$teamId': { access: [{ principal: 'self', role: 'viewer' }] } },
        propertySchemas: { support: { strict: true, types: { ticket: { propertiesSchema: { type: 'object' } } } } },
      },
    });
    expect(applied!.input).toEqual({ ...preview!.input, previewId: 'kcd_4_abc' });
    expect(result.stdout).toContain('Add scope team:$teamId');
    expect(result.stdout).toContain('self: viewer');
    expect(result.stdout).toContain('Add schema support');
    expect(result.stdout).toContain('config version 5');
    // The bundled module is gone afterwards.
    expect(await readdir(join(cli.cwd, '.mastra')).catch(() => [])).toEqual([]);
  }, 60_000);

  it('writes nothing when nothing changes, or when nobody can confirm', async () => {
    answers(UNCHANGED);
    const same = await apply();
    expect(same.exitCode, same.stderr).toBe(0);
    expect(same.stdout).toContain('Nothing to change');

    answers(ADDED);
    const unconfirmed = await apply();
    expect(unconfirmed.exitCode).toBe(1);
    expect(unconfirmed.stdout).toContain('Add scope team:$teamId');
    expect(unconfirmed.stderr.trim()).toBe('Error: Pass --yes to apply these changes.');
    expect(operations()).toEqual(['previewCodeDefinitions', 'previewCodeDefinitions']);
  }, 60_000);

  it('shows refusals and applies nothing', async () => {
    answers({
      ...ADDED,
      refused: [
        {
          path: 'propertySchemas.support',
          reason: 'changed-schema',
          message: 'support.ticket: use a new schema name for now',
        },
      ],
    });
    const result = await apply('--yes');
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('support.ticket: use a new schema name for now');
    expect(result.stderr).toContain('Nothing was applied');
    expect(operations()).toEqual(['previewCodeDefinitions']);
  }, 60_000);

  it('prints the preview, warning and outcome as JSON', async () => {
    answers({ ...ADDED, warning: WARNING }, { ...APPLIED, warning: WARNING });
    const result = await apply('--yes', '--json');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      applied: true,
      configVersion: 5,
      changes: ADDED.changes,
      refused: [],
      warning: WARNING,
    });
  }, 60_000);

  it('says what to do when the preview went stale or the key may not apply', async () => {
    replies = [
      { body: { result: ADDED } },
      { status: 409, body: { detail: 'Knowledge changed after this preview. Preview again.' } },
    ];
    const stale = await apply('--yes');
    expect(stale.exitCode).toBe(1);
    expect(stale.stderr.trim()).toBe('Error: Knowledge changed after this preview. Preview again.');

    replies = [{ status: 403, body: { detail: 'Requires an organization API key.' } }];
    const forbidden = await apply('--yes');
    expect(forbidden.exitCode).toBe(1);
    expect(forbidden.stderr.trim()).toBe('Error: Requires an organization API key.');
  }, 60_000);

  it('checks what was saved after a lost response instead of writing again', async () => {
    replies = [{ body: { result: ADDED } }, 'drop', { body: { result: { ...UNCHANGED, configVersion: 5 } } }];
    const landed = await apply('--yes');
    expect(landed.exitCode, landed.stderr).toBe(0);
    expect(landed.stdout).toContain('config version 5');

    replies = [{ body: { result: ADDED } }, 'drop', { body: { result: ADDED } }];
    const lost = await apply('--yes');
    expect(lost.exitCode).toBe(1);
    expect(lost.stderr).toContain('These changes are not in place yet. Run this again.');
    expect(operations().filter(name => name === 'applyCodeDefinitions')).toHaveLength(2);
  }, 60_000);

  it('never reports a lost change as applied when the second preview refuses it', async () => {
    // Another app declared the scope with its current rules in between, so nothing is left to change.
    const narrowing = { path: 'scopes.team:$teamId', action: 'change', lines: ['self: editor → viewer'] };
    const refusal = { path: 'scopes.team:$teamId', reason: 'shared', message: 'billing also declares this scope.' };
    replies = [
      { body: { result: { ...ADDED, changes: [narrowing] } } },
      'drop',
      { body: { result: { ...UNCHANGED, refused: [refusal] } } },
    ];
    const result = await apply('--yes', '--json');
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ applied: false, refused: [refusal] });
    expect(result.stderr).toContain('not in place');
  }, 60_000);

  it('treats a blank API URL as unset and trims one with spaces', async () => {
    const url = cli.env.MASTRA_KNOWLEDGE_API_URL;
    answers(UNCHANGED);
    cli.env.MASTRA_KNOWLEDGE_API_URL = ` ${url}/ `;
    const padded = await apply();
    expect(padded.exitCode, padded.stderr).toBe(0);
    cli.env.MASTRA_KNOWLEDGE_API_URL = ' ';
    // Stands in for the network, so this never calls the real service.
    cli.env.NODE_OPTIONS = `--import data:text/javascript,${encodeURIComponent(
      `globalThis.fetch = async url => { throw new Error(String(url)); };`,
    )}`;
    const blank = await apply();
    expect(blank.stderr).toContain('Knowledge at https://knowledge-api.mastra.ai did not answer.');
  }, 60_000);

  it('needs an API key, an app name and an instance before it calls Knowledge', async () => {
    delete cli.env.MASTRA_API_TOKEN;
    const key = await apply('--yes');
    expect(key.exitCode).toBe(1);
    expect(key.stderr).toMatch(/MASTRA_API_TOKEN.*organization API key.*knowledge:write.*org:settings:manage/);
    cli.env.MASTRA_API_TOKEN = 'org-key';
    const app = await cli.run(['knowledge', 'scopes', 'apply', '--instance', 'ki_1']);
    expect(app.stderr).toContain('Pass --app');
    const instance = await cli.run(['knowledge', 'scopes', 'apply', '--app', 'support']);
    expect(instance.stderr).toContain('MASTRA_KNOWLEDGE_INSTANCE_ID');
    expect(requests).toEqual([]);
  }, 60_000);
});

describe('loading the module', () => {
  it('follows tsconfig aliases and never hands the module credentials or .env values', async () => {
    await file('tsconfig.json', '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}');
    await file('src/roles.ts', `export const role = 'viewer' as const;`);
    await file('.env', 'LEAKED=from-dotenv');
    await file(
      'src/mastra/knowledge.scopes.ts',
      `import { role } from '@/roles';
       console.log('noise');
       const seen = ['MASTRA_API_TOKEN', 'LEAKED', 'OTHER_SECRET'].filter(name => process.env[name]);
       if (seen.length) throw new Error('saw ' + seen);
       export const knowledge = { scopes: { 'team:$teamId': { access: [{ principal: 'self', role }] } }, propertySchemas: {} };`,
    );
    cli.env.OTHER_SECRET = 'x';
    answers(UNCHANGED);
    const result = await apply('--json');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(requests[0]!.input.scopes['team:$teamId'].access[0].role).toBe('viewer');
    expect(JSON.parse(result.stdout)).toMatchObject({ applied: false, changes: [] });
  }, 60_000);

  it.each([
    ['no `knowledge` export', `export const other = 1;`, 'must export `knowledge`'],
    ['a missing map', `export const knowledge = { scopes: {} };`, 'propertySchemas'],
    [
      'a value that is not plain data',
      `export const knowledge = { scopes: { 'team:$teamId': { access: () => [] } }, propertySchemas: {} };`,
      'knowledge.scopes.team:$teamId.access is not plain data',
    ],
    [
      'an unsupported rule',
      MODULE.replace('subject: z.string()', 'subject: z.string().min(1)'),
      'support.ticket.subject: ',
    ],
    ['an import that is not there', `import './missing'; export const knowledge = {};`, './missing'],
  ])(
    'refuses %s before calling Knowledge',
    async (_name, text, message) => {
      await file('src/mastra/knowledge.scopes.ts', text);
      const result = await apply('--yes');
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(message);
      expect(result.stderr).not.toContain('    at ');
      expect(requests).toEqual([]);
    },
    60_000,
  );

  it('asks for --file when it finds no module or several', async () => {
    await file('knowledge.scopes.ts', MODULE);
    const several = await apply();
    expect(several.exitCode).toBe(1);
    expect(several.stderr).toContain('--file');
    answers(UNCHANGED);
    const chosen = await apply('--file', 'knowledge.scopes.ts');
    expect(chosen.exitCode, chosen.stderr).toBe(0);
    const missing = await apply('--file', 'nope.ts');
    expect(missing.stderr).toContain('nope.ts');
  }, 60_000);
});

describe('saved definitions', () => {
  it('generates without a key, then applies the file without the module', async () => {
    delete cli.env.MASTRA_API_TOKEN;
    const generated = await cli.run([
      'knowledge',
      'scopes',
      'apply',
      '--app',
      'support',
      '--generate',
      'out/knowledge.json',
    ]);
    expect(generated.exitCode, generated.stderr).toBe(0);
    expect(requests).toEqual([]);

    await file('src/mastra/knowledge.scopes.ts', `throw new Error('never run');`);
    cli.env.MASTRA_API_TOKEN = 'org-key';
    answers(ADDED, APPLIED);
    const applied = await apply('--artifact', 'out/knowledge.json', '--yes');
    expect(applied.exitCode, applied.stderr).toBe(0);
    expect(requests[1]!.input.scopes).toEqual({ 'team:$teamId': { access: [{ principal: 'self', role: 'viewer' }] } });

    // The set replaces everything the named app declares, so another app's file must not stand in for it.
    const other = await apply('--app', 'billing', '--artifact', 'out/knowledge.json', '--yes');
    expect(other.exitCode).toBe(1);
    expect(other.stderr).toContain('made for the app support');

    const path = join(cli.cwd, 'out/knowledge.json');
    await writeFile(path, (await readFile(path, 'utf8')).replace('viewer', 'owner'));
    const edited = await apply('--artifact', 'out/knowledge.json', '--yes');
    expect(edited.exitCode).toBe(1);
    expect(edited.stderr).toContain('changed after it was generated');
    await writeFile(path, '{}');
    expect((await apply('--artifact', 'out/knowledge.json')).stderr).toContain('not a file made by');
    expect(requests).toHaveLength(2);
  }, 90_000);

  it('rolls back only from a saved file, and fails when some of it is refused', async () => {
    const live = await apply('--rollback', '--yes');
    expect(live.exitCode).toBe(1);
    expect(live.stderr).toContain('--artifact');

    await cli.run(['knowledge', 'scopes', 'apply', '--app', 'support', '--generate', 'knowledge.json']);
    const narrowed = {
      ...ADDED,
      changes: [{ path: 'scopes.team:$teamId', action: 'change', lines: ['self: editor → viewer'] }],
      refused: [WIDENS],
      warning: WARNING,
    };
    answers(narrowed, { ...narrowed, previewId: undefined, configVersion: 5, changed: true });
    const mixed = await apply('--artifact', 'knowledge.json', '--rollback', '--yes');
    expect(mixed.exitCode).toBe(1);
    expect(requests.map(({ input }) => input.rollback)).toEqual([true, true]);
    expect(mixed.stdout).toContain('self: editor → viewer');
    expect(mixed.stdout).toContain(WARNING);
    expect(mixed.stdout).toContain('config version 5');
    expect(mixed.stdout).toContain(WIDENS.message);
    expect(mixed.stderr).toContain('Do not launch');

    // The retry finds the restriction in place and still refuses to launch.
    requests = [];
    answers({ ...UNCHANGED, refused: [WIDENS] });
    const retry = await apply('--artifact', 'knowledge.json', '--rollback', '--yes');
    expect(retry.exitCode).toBe(1);
    expect(operations()).toEqual(['previewCodeDefinitions']);
  }, 90_000);

  it('uses what the second preview refuses after a lost rollback', async () => {
    await cli.run(['knowledge', 'scopes', 'apply', '--app', 'support', '--generate', 'knowledge.json']);
    const change = { path: 'scopes.team:$teamId', action: 'change', lines: ['self: editor → viewer'] };
    const rollback = (...refused: unknown[]) => {
      const reply = (body: object) => ({ body: { result: { ...ADDED, ...body } } });
      replies = [reply({ changes: [change] }), 'drop', reply({ changes: [], refused })];
      return apply('--artifact', 'knowledge.json', '--rollback', '--yes', '--json');
    };
    const landed = await rollback(WIDENS);
    expect(landed.exitCode).toBe(1);
    expect(JSON.parse(landed.stdout)).toMatchObject({ applied: true, refused: [WIDENS] });
    expect(landed.stderr).toContain('Do not launch');

    // Refusing the very change that was sent means it is not there.
    const refusal = { ...WIDENS, path: change.path, reason: 'shared' };
    const lost = await rollback(refusal);
    expect(lost.exitCode).toBe(1);
    expect(JSON.parse(lost.stdout)).toMatchObject({ applied: false, refused: [refusal] });
    expect(lost.stderr).toContain('not in place');
  }, 90_000);
});
