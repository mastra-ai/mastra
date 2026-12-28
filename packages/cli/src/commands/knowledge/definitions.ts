import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface Definitions {
  scopes: Record<string, unknown>;
  propertySchemas: Record<string, unknown>;
}

const FILE_FORMAT = 'mastra-knowledge-definitions/1';
const LOAD_TIMEOUT_MS = 60_000;
const LOCATIONS = ['src/mastra', 'src', '.'].flatMap(dir =>
  ['ts', 'js'].map(ext => join(dir, `knowledge.scopes.${ext}`)),
);
// What Node needs to start. The module gets nothing else: no keys, and no .env file.
const CHILD_ENV = ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'USERPROFILE'];

const LOADER = `
const plain = (value, path) => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return;
  const proto = typeof value === 'object' && Object.getPrototypeOf(value);
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null)
    throw new Error(path + ' is not plain data');
  for (const [key, item] of Object.entries(value))
    if (item !== undefined || Array.isArray(value)) plain(item, path + '.' + key);
};
const answer = message => process.send(message, () => process.exit());
try {
  const { knowledge } = await import(process.argv[1]);
  if (!knowledge || typeof knowledge !== 'object') throw new Error('The module must export \`knowledge\`, made with defineKnowledgeConfig()');
  plain(knowledge, 'knowledge');
  answer({ knowledge });
} catch (error) {
  answer({ error: error instanceof Error ? error.message : String(error) });
}
`;

const isMap = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function checked(knowledge: unknown): Definitions {
  const { scopes, propertySchemas } = (knowledge ?? {}) as Partial<Definitions>;
  if (!isMap(scopes)) throw new Error('knowledge.scopes must be an object. Use defineKnowledgeConfig().');
  if (!isMap(propertySchemas))
    throw new Error('knowledge.propertySchemas must be an object. Use defineKnowledgeConfig().');
  return { scopes, propertySchemas };
}

function findModule(file?: string): string {
  if (file) {
    if (!existsSync(file)) throw new Error(`${file} not found.`);
    return resolve(file);
  }
  const found = LOCATIONS.filter(path => existsSync(path));
  if (found.length === 1) return resolve(found[0]!);
  throw new Error(
    found.length
      ? `Found ${found.join(' and ')}. Choose one with --file <path>.`
      : 'No knowledge.scopes.ts here, in src or in src/mastra. Pass --file <path>.',
  );
}

function appDirectory(entry: string): string {
  for (let dir = dirname(entry); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    if (dir === dirname(dir)) return dirname(entry);
  }
}

/** Runs the bundle in its own process, so app code never sees the CLI's credentials or writes to its output. */
function run(bundle: string, name: string): Promise<unknown> {
  return new Promise((done, fail) => {
    const env = Object.fromEntries(CHILD_ENV.flatMap(key => (process.env[key] ? [[key, process.env[key]]] : [])));
    const child = spawn(process.execPath, ['--input-type=module', '--eval', LOADER, pathToFileURL(bundle).href], {
      env: env as NodeJS.ProcessEnv,
      // Whatever the module prints goes to stderr, which keeps --json output clean.
      stdio: ['ignore', 2, 2, 'ipc'],
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      fail(new Error(`${name} did not finish loading within ${LOAD_TIMEOUT_MS / 1000} seconds.`));
    }, LOAD_TIMEOUT_MS);
    child.once('message', (message: { knowledge?: unknown; error?: string }) => {
      if (message.error === undefined) done(message.knowledge);
      else fail(new Error(`${name}: ${message.error}`));
    });
    child.once('error', fail);
    child.once('close', () => {
      clearTimeout(timer);
      fail(new Error(`${name} exited before it finished loading.`));
    });
  });
}

/** The definitions the app's module exports. Only that module and what it imports run. */
export async function loadDefinitions(file?: string): Promise<Definitions> {
  const entry = findModule(file);
  // Inside the app, so the bundle finds the packages the app installed.
  const parent = join(appDirectory(entry), '.mastra');
  const created = await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, 'knowledge-'));
  try {
    const { bundleModule } = await import('@mastra/deployer/build');
    return checked(await run(await bundleModule(entry, dir), relative(process.cwd(), entry)));
  } finally {
    await rm(dir, { recursive: true, force: true });
    if (created) await rmdir(parent).catch(() => {});
  }
}

const digest = (app: string, knowledge: Definitions) =>
  createHash('sha256')
    .update(JSON.stringify([FILE_FORMAT, app, knowledge]))
    .digest('hex');

export async function saveDefinitions(path: string, app: string, knowledge: Definitions) {
  await mkdir(dirname(resolve(path)), { recursive: true });
  const saved = { format: FILE_FORMAT, app, digest: digest(app, knowledge), knowledge };
  await writeFile(path, `${JSON.stringify(saved, null, 2)}\n`);
}

/** Reads a saved file. The digest catches edits and damage; it does not prove who made the file. */
export async function readDefinitions(path: string, app: string): Promise<Definitions> {
  let saved: { format?: unknown; app?: unknown; digest?: unknown; knowledge?: unknown } | null;
  try {
    saved = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`${path} not found.`);
    saved = null;
  }
  if (saved?.format !== FILE_FORMAT || typeof saved.app !== 'string')
    throw new Error(`${path} is not a file made by --generate.`);
  const knowledge = checked(saved.knowledge);
  if (saved.digest !== digest(saved.app, knowledge)) throw new Error(`${path} changed after it was generated.`);
  if (saved.app !== app) throw new Error(`${path} was made for the app ${saved.app}, not ${app}.`);
  return knowledge;
}
