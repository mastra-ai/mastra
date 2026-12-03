import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from '@babel/parser';
import * as t from '@babel/types';
import * as p from '@clack/prompts';
import { getPackageInfo } from 'local-pkg';
import color from 'picocolors';
import semver from 'semver';

import { DepsService } from '../../services/service.deps';
import { resolveFrom } from '../../utils/mastra-packages';
import { isInteractive } from '../auth/credentials';

const KNOWLEDGE_MODULE = '@mastra/core/knowledge';
const ROUTES_MODULE = '@mastra/server/server-adapter';
const AGENT_ENTRY = "knowledge: 'knowledge',";
/** Store packages with the Knowledge storage domain, and the first release of each with the page API it needs. */
const KNOWLEDGE_STORE_VERSIONS: Record<string, string> = {
  '@mastra/libsql': '1.29.0',
  '@mastra/pg': '1.35.0',
  '@mastra/mysql': '0.16.0',
  '@mastra/mongodb': '1.26.0',
};
const STORAGE_REQUIREMENT =
  'Knowledge uses your Mastra storage, which has to support it: LibSQL, PostgreSQL, MySQL, MongoDB, or the in-memory default.';
/** The first releases with Knowledge (`@mastra/core/knowledge`) and `KNOWLEDGE_ROUTES`. */
const KNOWLEDGE_MIN_VERSION = '1.82.0';

interface MastraKnowledgePlan {
  /** The entry file with every part that could be added safely. */
  content: string;
  /** Lines to add by hand, for the parts that couldn't be edited safely. */
  manual: string[];
  /** Whether the config registers Knowledge under the `knowledge` key, which the starter agent refers to. */
  registered: boolean;
  /** Whether the routes need adding to the project's server.ts by hand. */
  routesInServerFile?: boolean;
  /** Store packages the Knowledge setup relies on, whose versions still need checking. */
  storagePackages: string[];
}

function parseSource(source: string) {
  try {
    return parse(source, { sourceType: 'module', plugins: ['typescript'] });
  } catch {
    return undefined;
  }
}

/** The local name a value import of `name` from `module` is bound to, if the file has one. */
function importedName(ast: t.File | undefined, module: string, name: string) {
  for (const statement of ast?.program.body ?? []) {
    if (!t.isImportDeclaration(statement) || statement.source.value !== module || statement.importKind === 'type') {
      continue;
    }
    for (const specifier of statement.specifiers) {
      if (
        t.isImportSpecifier(specifier) &&
        specifier.importKind !== 'type' &&
        t.isIdentifier(specifier.imported, { name })
      ) {
        return specifier.local.name;
      }
    }
  }
  return undefined;
}

/**
 * Whether a `storage` value supports Knowledge, and through which store packages: `supported` is `false` when it
 * only constructs stores without the Knowledge domain, and `undefined` when that can't be told from the file.
 */
function storageSupport(ast: t.File, storage: t.Node): { supported: boolean | undefined; packages: string[] } {
  const sources = new Map<string, { module: string; name: string }>();
  const variables = new Map<string, t.Node>();
  for (const statement of ast.program.body) {
    if (t.isImportDeclaration(statement)) {
      for (const specifier of statement.specifiers) {
        if (t.isImportSpecifier(specifier) && t.isIdentifier(specifier.imported)) {
          sources.set(specifier.local.name, { module: statement.source.value, name: specifier.imported.name });
        }
      }
    }
    const declaration = t.isExportNamedDeclaration(statement) ? statement.declaration : statement;
    if (t.isVariableDeclaration(declaration) && declaration.kind === 'const') {
      for (const entry of declaration.declarations) {
        if (t.isIdentifier(entry.id) && entry.init) variables.set(entry.id.name, entry.init);
      }
    }
  }
  // Follow `storage` / `storage: store` to a module-level `const store = new …`.
  const value = t.isIdentifier(storage) ? variables.get(storage.name) : storage;
  // A composite store serves Knowledge from its default store, unless its domains route Knowledge elsewhere.
  const callee = t.isNewExpression(value) && t.isIdentifier(value.callee) && sources.get(value.callee.name);
  if (callee && callee.module === '@mastra/core/storage' && callee.name === 'MastraCompositeStore') {
    const config = (value as t.NewExpression).arguments[0];
    const fallback = isPlainObject(config) ? property(config, 'default') : undefined;
    const domains = isPlainObject(config) ? property(config, 'domains') : undefined;
    const ownKnowledge = domains && !(isPlainObject(domains.value) && !property(domains.value, 'knowledge'));
    return fallback && !ownKnowledge ? storageSupport(ast, fallback.value) : { supported: undefined, packages: [] };
  }
  // The stores `storage` may be: the value itself, or each branch of a `? :`, `||` or `??`.
  const stores: Array<{ module: string; name: string }> = [];
  let unresolved = false;
  const collect = (node: t.Node | null | undefined): void => {
    if (t.isConditionalExpression(node)) return [node.consequent, node.alternate].forEach(collect);
    if (t.isLogicalExpression(node)) return [node.left, node.right].forEach(collect);
    const store = t.isNewExpression(node) && t.isIdentifier(node.callee) && sources.get(node.callee.name);
    if (store) stores.push(store);
    else unresolved = true;
  };
  collect(value);
  const known = stores.filter(
    store =>
      store.module in KNOWLEDGE_STORE_VERSIONS ||
      (store.module.startsWith('@mastra/core') && store.name === 'InMemoryStore'),
  );
  const packages = [
    ...new Set(known.flatMap(store => (store.module in KNOWLEDGE_STORE_VERSIONS ? [store.module] : []))),
  ];
  // A wrapper or a conditional with any store we don't recognize could still route Knowledge to it.
  if (unresolved || !stores.length || (known.length && known.length < stores.length)) {
    return { supported: undefined, packages };
  }
  return { supported: known.length > 0, packages };
}

function property(object: t.ObjectExpression, name: string) {
  return object.properties.find(
    (entry): entry is t.ObjectProperty =>
      t.isObjectProperty(entry) &&
      !entry.computed &&
      (t.isIdentifier(entry.key, { name }) || t.isStringLiteral(entry.key, { value: name })),
  );
}

// A spread or computed key could hide or override the settings we add.
function isPlainObject(node: t.Node | null | undefined): node is t.ObjectExpression {
  return t.isObjectExpression(node) && node.properties.every(entry => t.isObjectProperty(entry) && !entry.computed);
}

/** The file's one `new <name>(...)`, if it has exactly one. */
function constructorCall(ast: t.File | undefined, name: string, module: string) {
  if (!ast) return undefined;
  const localName = importedName(ast, module, name) ?? name;
  const calls: t.NewExpression[] = [];
  t.traverseFast(ast, node => {
    if (t.isNewExpression(node) && t.isIdentifier(node.callee, { name: localName })) calls.push(node);
  });
  return calls.length === 1 ? calls[0] : undefined;
}

/** The config object of the file's one `new <name>({ ... })`, when it's a plain object we can edit. */
function constructorConfig(ast: t.File | undefined, name: string, module: string) {
  const config = constructorCall(ast, name, module)?.arguments[0];
  return isPlainObject(config) ? config : undefined;
}

/** Where a new first property goes: right after an object's `{` and line break. */
function insertionOffset(source: string, object: t.ObjectExpression | undefined) {
  if (object?.start == null) return undefined;
  const opening = /^\{\r?\n/.exec(source.slice(object.start));
  return opening ? object.start + opening[0].length : undefined;
}

/**
 * Works out what a Mastra entry file is missing for Knowledge, and adds what it safely can. `files` says which
 * file-routed singletons (`server.ts`, `storage.ts` next to the entry file) the project has.
 */
export function planMastraKnowledge(
  source: string,
  files: { server?: boolean; storage?: boolean } = {},
): MastraKnowledgePlan {
  const ast = parseSource(source);
  const knowledgeName = importedName(ast, KNOWLEDGE_MODULE, 'Knowledge');
  const scopesName = importedName(ast, KNOWLEDGE_MODULE, 'knowledgeMemoryScopes');
  const routesName = importedName(ast, ROUTES_MODULE, 'KNOWLEDGE_ROUTES');
  const missingNames = [!knowledgeName && 'Knowledge', !scopesName && 'knowledgeMemoryScopes'].filter(Boolean);
  const knowledgeImport = missingNames.length
    ? `import { ${missingNames.join(', ')} } from '${KNOWLEDGE_MODULE}';`
    : '';
  const routesImport = routesName ? '' : `import { KNOWLEDGE_ROUTES } from '${ROUTES_MODULE}';`;
  const routes = routesName ?? 'KNOWLEDGE_ROUTES';
  // Without its own storage, Knowledge uses the Mastra storage; the routes show it in Studio.
  const knowledgeEntry = `  knowledge: { knowledge: new ${knowledgeName ?? 'Knowledge'}({ id: 'knowledge', scopes: ${scopesName ?? 'knowledgeMemoryScopes'}(), tools: true }) },`;
  const serverEntry = `  server: { apiRoutes: [...${routes}] },`;
  const manualSetup = (): MastraKnowledgePlan => ({
    content: source,
    storagePackages: [],
    manual: [
      ...[knowledgeImport, routesImport].filter(Boolean),
      '',
      'new Mastra({',
      knowledgeEntry,
      ...(files.server ? [] : [serverEntry]),
      '});',
    ],
    registered: false,
    routesInServerFile: files.server,
  });

  // A config-less `new Mastra()` (what `mastra init` writes without examples) gets an empty config to fill.
  const emptyCall = constructorCall(ast, 'Mastra', '@mastra/core/mastra');
  if (emptyCall?.arguments.length === 0 && emptyCall.end != null && source[emptyCall.end - 1] === ')') {
    const plan = planMastraKnowledge(
      `${source.slice(0, emptyCall.end - 1)}{\n}${source.slice(emptyCall.end - 1)}`,
      files,
    );
    return plan.manual.length ? manualSetup() : plan;
  }
  const config = constructorConfig(ast, 'Mastra', '@mastra/core/mastra');
  const offset = insertionOffset(source, config);
  if (!config || offset === undefined) return manualSetup();

  const knowledge = property(config, 'knowledge');
  const storage = property(config, 'storage');
  // Without a storage option, Mastra uses storage.ts if there is one, otherwise its in-memory store.
  const support = storage
    ? storageSupport(ast!, storage.value)
    : { supported: files.storage ? undefined : true, packages: [] };
  // Knowledge inherits the Mastra storage, so only set it up when that storage is known to support it.
  if (!knowledge && support.supported !== true) {
    const why =
      support.supported === false
        ? "// Your Mastra storage doesn't support Knowledge."
        : "// Couldn't confirm that your Mastra storage supports Knowledge.";
    const setup = manualSetup();
    return { ...setup, manual: [why, `// ${STORAGE_REQUIREMENT}`, ...setup.manual] };
  }
  const server = property(config, 'server');
  const serverConfig = isPlainObject(server?.value) ? server.value : undefined;
  const apiRoutes = serverConfig && property(serverConfig, 'apiRoutes');
  // An import or a comment doesn't mount the routes; only a spread in this server's route list does.
  const hasRoutes =
    t.isArrayExpression(apiRoutes?.value) &&
    apiRoutes.value.elements.some(
      element => t.isSpreadElement(element) && t.isIdentifier(element.argument, { name: routes }),
    );

  const plan: MastraKnowledgePlan = {
    content: source,
    storagePackages: support.packages,
    manual: [],
    registered: isPlainObject(knowledge?.value) && property(knowledge.value, 'knowledge') !== undefined,
  };
  const imports: string[] = [];
  const entries: string[] = [];
  if (!knowledge) {
    if (knowledgeImport) imports.push(knowledgeImport);
    entries.push(knowledgeEntry);
    plan.registered = true;
  }
  if (!hasRoutes) {
    const serverOffset = insertionOffset(source, serverConfig);
    if (!server && !files.server) {
      entries.push(serverEntry);
    } else if (!server) {
      // A server config here would replace server.ts, so the routes go there instead.
      plan.routesInServerFile = true;
    } else if (serverConfig && !apiRoutes && serverOffset !== undefined) {
      const indent = /^[ \t]*/.exec(source.slice(serverOffset))?.[0] || '    ';
      const line = `${indent}apiRoutes: [...${routes}],`;
      plan.content = `${source.slice(0, serverOffset)}${line}\n${source.slice(serverOffset)}`;
    } else if (t.isArrayExpression(apiRoutes?.value) && apiRoutes.value.start != null) {
      // Append to the existing routes, so custom ones stay.
      const last = apiRoutes.value.elements.at(-1);
      const at = last?.end ?? apiRoutes.value.start + 1;
      plan.content = `${source.slice(0, at)}${last ? ', ' : ''}...${routes}${source.slice(at)}`;
    } else {
      if (routesImport) plan.manual.push(routesImport, '');
      plan.manual.push(
        ...(apiRoutes
          ? ['// Add to your existing server.apiRoutes, keeping the routes already there:', `...${routes},`]
          : ['// In your server settings:', `apiRoutes: [...${routes}],`]),
      );
    }
    if (!plan.manual.length && !plan.routesInServerFile && routesImport) imports.push(routesImport);
  }
  const insertion = entries.map(entry => `${entry}\n`).join('');
  plan.content =
    imports.map(line => `${line}\n`).join('') + plan.content.slice(0, offset) + insertion + plan.content.slice(offset);
  // Never write a file that declares a name twice or no longer parses.
  const newNames = [
    ...(knowledge ? [] : missingNames),
    ...(imports.includes(routesImport) ? ['KNOWLEDGE_ROUTES'] : []),
  ];
  const usedNames = new Set<string>();
  t.traverseFast(ast!, node => {
    if (t.isIdentifier(node)) usedNames.add(node.name);
  });
  const conflict = newNames.some(name => typeof name === 'string' && usedNames.has(name));
  return conflict || (plan.content !== source && !parseSource(plan.content)) ? manualSetup() : plan;
}

/** Attaches the registered Knowledge to an agent, or returns undefined when the file doesn't match the starter. */
export function addKnowledgeToAgent(source: string): string | undefined {
  const config = constructorConfig(parseSource(source), 'Agent', '@mastra/core/agent');
  if (!config || property(config, 'knowledge')) return undefined;
  const memory = property(config, 'memory');
  if (memory?.start == null) return undefined;
  const indent = /^[ \t]*/.exec(source.slice(source.lastIndexOf('\n', memory.start) + 1))?.[0] || '  ';
  return `${source.slice(0, memory.start)}${AGENT_ENTRY}\n${indent}${source.slice(memory.start)}`;
}

/**
 * A compact diff of `before` → `after`: added lines marked `+` in green, removed lines `-` in red, up to
 * `context` unchanged lines around them dimmed, and `⋮` where unchanged lines are skipped.
 */
export function renderDiff(before: string, after: string, context = 2): string {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  // Our edits only add a few lines (and at most rewrite one), so match lines by looking a short way ahead.
  // This stays linear in file size, unlike a full LCS table.
  const lookahead = 50;
  const lines: Array<{ text: string; mark: ' ' | '+' | '-' }> = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push({ text: a[i]!, mark: ' ' });
      i++;
      j++;
      continue;
    }
    let next = -1;
    for (let k = j; i < a.length && k < Math.min(b.length, j + lookahead + 1); k++) {
      if (b[k] === a[i]) {
        next = k;
        break;
      }
    }
    if (j < b.length && (i >= a.length || next !== -1)) {
      const stop = i < a.length ? next : b.length;
      while (j < stop) lines.push({ text: b[j++]!, mark: '+' });
    } else {
      lines.push({ text: a[i++]!, mark: '-' });
    }
  }
  const shown = lines.map((_, index) =>
    lines.slice(Math.max(0, index - context), index + context + 1).some(line => line.mark !== ' '),
  );
  const output: string[] = [];
  lines.forEach((line, index) => {
    if (!shown[index]) {
      if (index === 0 || shown[index - 1]) output.push(color.dim('⋮'));
      return;
    }
    const text = `${line.mark} ${line.text}`;
    output.push(line.mark === '+' ? color.green(text) : line.mark === '-' ? color.red(text) : color.dim(text));
  });
  return output.join('\n');
}

/**
 * `mastra init --knowledge`: shows what local Knowledge setup the project is missing and, once the user agrees
 * (or passes `--yes`), adds it. Anything that can't be edited safely is printed to add by hand.
 */
export async function enableKnowledge({
  dirPath,
  versionTag,
  agentFile = 'agent.ts',
  yes = false,
}: {
  dirPath: string;
  versionTag?: string;
  /** The agent to attach Knowledge to, under `agents/`, when it matches the starter. */
  agentFile?: string;
  /** Apply the changes without asking. */
  yes?: boolean;
}) {
  const indexPath = path.join(dirPath, 'index.ts');
  const agentPath = path.join(dirPath, 'agents', agentFile);
  const relative = (filePath: string) => path.relative(process.cwd(), filePath);
  const indexSource = await fs.readFile(indexPath, 'utf8').catch(() => '');
  // mastra dev loads a sibling server.ts or storage.ts that has a default export in place of a missing option.
  const fileRouted = async (name: string) => {
    for (const file of ['.ts', '.js', '.mts', '.mjs'].map(ext => path.join(dirPath, `${name}${ext}`))) {
      if (/\bexport\s+default\b/.test(await fs.readFile(file, 'utf8').catch(() => ''))) return file;
    }
    return undefined;
  };
  const serverFile = await fileRouted('server');
  const plan = planMastraKnowledge(indexSource, { server: !!serverFile, storage: !!(await fileRouted('storage')) });
  const agentSource = await fs.readFile(agentPath, 'utf8').catch(() => undefined);
  // The agent refers to Knowledge by key, so it's only attached once that key is registered.
  const agentContent = plan.registered && agentSource !== undefined ? addKnowledgeToAgent(agentSource) : undefined;
  const depService = new DepsService();
  const manifest = await fs
    .readFile(path.join(process.cwd(), 'package.json'), 'utf8')
    .then(content => JSON.parse(content) as Record<string, Record<string, string> | undefined>)
    .catch(() => ({}) as Record<string, undefined>);
  const declared = (name: string) => manifest.dependencies?.[name] ?? manifest.devDependencies?.[name];
  // Resolved like Node would, so packages hoisted to a monorepo root count too.
  const installedVersion = async (name: string) => {
    const installed = await getPackageInfo(name, resolveFrom(process.cwd())).then(
      info => info?.version,
      () => undefined,
    );
    const range = declared(name);
    return installed ?? (range && semver.validRange(range) ? semver.minVersion(range)?.version : range);
  };
  // A @mastra/server the project doesn't declare (e.g. one the CLI brought along) gets installed, not checked.
  const serverDeclared = declared('@mastra/server') !== undefined;
  const requirements: Array<[name: string, min: string]> = [
    ['@mastra/core', KNOWLEDGE_MIN_VERSION],
    ...(serverDeclared ? [['@mastra/server', KNOWLEDGE_MIN_VERSION] as [string, string]] : []),
    ...plan.storagePackages.map((name): [string, string] => [name, KNOWLEDGE_STORE_VERSIONS[name]!]),
  ];
  const versions = new Map<string, string | undefined>();
  const outdated: Array<{ name: string; version: string; min: string }> = [];
  for (const [name, min] of requirements) {
    const version = await installedVersion(name);
    versions.set(name, version);
    const coerced = version ? semver.coerce(version) : null;
    if (version && coerced && semver.lt(coerced, min)) outdated.push({ name, version, min });
  }
  // Upgrading is left to the user, so a project on releases that predate Knowledge stops here, before any edits.
  if (outdated.length) {
    const upgrade = requirements
      .filter(([name]) => versions.get(name) !== undefined)
      .map(([name]) => `${name}@${versionTag ?? 'latest'}`);
    const add = depService.packageManager === 'npm' ? 'install' : 'add';
    p.log.error(
      [
        'Knowledge needs newer Mastra packages:',
        ...outdated.map(({ name, version, min }) => `  ${color.cyan(name)} ${version} (needs ${min} or later)`),
        '',
        `Upgrade them, then run ${color.cyan('mastra init --knowledge')} again:`,
        `  ${color.cyan(`${depService.packageManager} ${add} ${upgrade.join(' ')}`)}`,
      ].join('\n'),
    );
    return { applied: false, manual: false, agentUpdated: false, outcome: 'outdated' } as const;
  }
  // @mastra/server is released in step with @mastra/core, so the matching version always fits the installed Core.
  const coreVersion = versions.get('@mastra/core');
  const serverPackage = serverDeclared
    ? undefined
    : `@mastra/server@${coreVersion && semver.valid(coreVersion) ? coreVersion : (versionTag ?? 'latest')}`;

  const indexChanged = plan.content !== indexSource;
  const hasChanges = serverPackage !== undefined || indexChanged || agentContent !== undefined;
  // Only rendered when someone will read it, so `--yes` skips the diff entirely.
  const describeChanges = () => [
    ...(serverPackage ? [`Install ${color.cyan(serverPackage)}`] : []),
    ...(indexChanged ? [`${color.cyan(relative(indexPath))}\n${renderDiff(indexSource, plan.content)}`] : []),
    ...(agentContent ? [`${color.cyan(relative(agentPath))}\n${renderDiff(agentSource!, agentContent)}`] : []),
  ];
  const manual = plan.manual.length
    ? [`Add this to ${color.cyan(relative(indexPath))} yourself:\n\n${plan.manual.join('\n')}`]
    : [];
  if (plan.routesInServerFile) {
    manual.push(
      `Add the routes to ${color.cyan(relative(serverFile!))} yourself, keeping the ones already there:\n\nimport { KNOWLEDGE_ROUTES } from '${ROUTES_MODULE}';\n\napiRoutes: [/* your routes */ ...KNOWLEDGE_ROUTES],`,
    );
  }
  const manualSteps = plan.manual.length > 0 || !!plan.routesInServerFile;
  if (!agentContent && !(agentSource && /\bknowledge\s*:/.test(agentSource))) {
    manual.push(
      plan.registered
        ? `To let an agent save and search notes, add ${color.cyan(AGENT_ENTRY)} to it.`
        : `To let an agent save and search notes, set its ${color.cyan('knowledge')} option to the key your Knowledge is registered under.`,
    );
  }
  const finish = (steps: string[], restart = true) => {
    const body = steps.length
      ? steps
      : [`${color.cyan(relative(indexPath))} already registers Knowledge and its routes.`];
    const next = restart ? `\n\nRestart ${color.cyan('mastra dev')}, then open Knowledge in Studio.` : '';
    p.note(`${body.join('\n\n')}${next}`, 'Knowledge (alpha)');
  };

  let apply = hasChanges;
  let asked = false;
  if (apply && !yes) {
    if (isInteractive()) {
      asked = true;
      p.note(describeChanges().join('\n\n'), 'Knowledge (alpha): changes to apply');
      const answer = await p.confirm({ message: 'Apply these changes?', initialValue: true });
      apply = answer === true;
    } else {
      apply = false;
    }
  }
  if (!apply) {
    if (hasChanges) {
      finish(
        [
          `Nothing was changed. Run with ${color.cyan('--yes')} to apply, or make these changes yourself:`,
          ...describeChanges(),
          ...manual,
        ],
        false,
      );
    } else {
      finish(manual, !manualSteps);
    }
    const outcome = hasChanges ? (asked ? 'declined' : 'printed') : manualSteps ? 'manual' : 'already_set_up';
    return { applied: false, manual: manualSteps, agentUpdated: false, outcome } as const;
  }

  if (serverPackage) await depService.installPackages([serverPackage]);
  if (indexChanged) await fs.writeFile(indexPath, plan.content, 'utf8');
  if (agentContent) await fs.writeFile(agentPath, agentContent, 'utf8');
  const updated = [...(indexChanged ? [indexPath] : []), ...(agentContent ? [agentPath] : [])];
  finish([
    ...(updated.length ? [`Updated ${updated.map(file => color.cyan(relative(file))).join(' and ')}.`] : []),
    ...manual,
    ...(agentContent ? ['The agent can now save and search notes.'] : []),
  ]);
  return {
    applied: true,
    manual: manualSteps,
    agentUpdated: agentContent !== undefined,
    outcome: 'applied',
  } as const;
}
