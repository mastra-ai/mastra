// Fails when a tier 1 storage lacks a capability of core's memory or workflows domain, or doesn't run the shared
// storage tests. It reads the source instead of running it, so it needs no database and also covers core-only PRs.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-classic';
import { KNOWN_GAPS, STORAGE_TIERS } from './adapter-tiers.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOMAINS = { memory: 'MemoryStorage', workflows: 'WorkflowsStorage' };
const SHARED_SUITE = 'createTestSuite';
/** Capabilities that the shared suite doesn't test, because their tests need more than a store. */
const SEPARATE_SUITES: Record<string, string> = { tryAdmitSignalRun: 'createSignalAdmissionTest' };

type Members = Map<string, ts.ClassElement>;

function parse(file: string) {
  return ts.createSourceFile(file, readFileSync(file, 'utf-8'), ts.ScriptTarget.Latest, true);
}

function sourceFiles(adapter: string) {
  const root = join(repoRoot, 'stores', adapter);
  const src = existsSync(join(root, 'src')) ? join(root, 'src') : root;
  return readdirSync(src, { recursive: true, encoding: 'utf-8' })
    .filter(file => file.endsWith('.ts'))
    .map(file => join(src, file));
}

function findClass(files: string[], matches: (node: ts.ClassDeclaration) => boolean): Members | undefined {
  for (const file of files) {
    const found = parse(file).statements.find(node => ts.isClassDeclaration(node) && matches(node));
    if (found)
      return new Map((found as ts.ClassDeclaration).members.map(member => [member.name?.getText() ?? '', member]));
  }
}

const extendsClass = (name: string) => (node: ts.ClassDeclaration) =>
  node.heritageClauses?.some(clause => clause.types.some(type => type.expression.getText() === name)) ?? false;

const isCapability = (name: string, member: ts.ClassElement) =>
  /^supports[A-Z]/.test(name) || (ts.isMethodDeclaration(member) && !!member.questionToken);

/** Whether the storage has the capability in at least one setup: only a literal `false` counts as missing. */
function hasCapability(name: string, adapter: Members, base: Members): boolean {
  const member = adapter.get(name) ?? base.get(name);
  if (!member) return false;

  let value: ts.Expression | undefined;
  if (ts.isPropertyDeclaration(member)) {
    value = member.initializer;
    // Assigned in the constructor
    if (!value) return adapter.has(name);
  } else if (ts.isMethodDeclaration(member) || ts.isGetAccessor(member)) {
    if (!member.body) return false;
    const [statement] = member.body.statements;
    value = statement && ts.isReturnStatement(statement) ? statement.expression : undefined;
  }

  if (value?.kind === ts.SyntaxKind.FalseKeyword) return false;
  // A default that depends on another capability, such as `return !this.supportsRunJournal()`
  const negated = value?.getText().match(/^!this\.(supports\w+)(\(\))?$/)?.[1];
  return negated ? !hasCapability(negated, adapter, base) : true;
}

/** Whether the storage's CI job sets the variable: in a test script, or in the step that runs its tests. */
function isSetInCi(variable: string, adapter: string) {
  if (variable === 'CI') return true;
  const store = adapter.split('/')[0];
  const { scripts } = JSON.parse(readFileSync(join(repoRoot, 'stores', store, 'package.json'), 'utf-8'));
  const steps = readFileSync(join(repoRoot, '.github/workflows/test-combined-stores.yml'), 'utf-8')
    .split(/^ +- name: /m)
    .filter(step => step.includes('run: pnpm test') && /working-directory: stores\/(\S+)/.exec(step)?.[1] === store);
  return (
    Object.entries<string>(scripts).some(
      ([name, script]) => /^test(:|$)/.test(name) && script.includes(`${variable}=`),
    ) || steps.some(step => new RegExp(`^ +${variable}:`, 'm').test(step))
  );
}

/** Whether a condition around a suite holds in CI. A condition without environment variables counts as true. */
function holdsInCi(condition: ts.Expression, adapter: string) {
  const file = condition.getSourceFile().text;
  // Follows `const url = process.env.URL`
  const text = condition
    .getText()
    .replace(
      /(?<![.\w])[A-Za-z_]\w*/g,
      name => file.match(new RegExp(`^const ${name} = (.*process\\.env.*);`, 'm'))?.[1] ?? name,
    );
  const negated = /^!|!==/.test(text);
  return [...text.matchAll(/process\.env\.(\w+)/g)].every(([, variable]) => isSetInCi(variable, adapter) !== negated);
}

/** The name of a helper such as `const withPeer = () => {}` or `function withPeer() {}`. */
function helperName(node: ts.Node) {
  if (ts.isFunctionDeclaration(node)) return node.name?.text;
  const isFunction = ts.isArrowFunction(node) || ts.isFunctionExpression(node);
  if (isFunction && ts.isVariableDeclaration(node.parent)) return node.parent.name.getText();
}

/**
 * Whether the call runs in CI, given the `if`, `describe.skip`, `describe.skipIf` and `describe.runIf` around it.
 * A call inside a helper runs when a call of the helper does.
 */
function runsInCi(call: ts.Node, adapter: string, helpers: string[] = []): boolean {
  for (let node = call.parent; node; node = node.parent) {
    const helper = helperName(node);
    if (helper)
      return !helpers.includes(helper) && callsInCi(helper, call.getSourceFile(), adapter, [...helpers, helper]);
    if (ts.isIfStatement(node) && !holdsInCi(node.expression, adapter)) return false;
    let callee: ts.Expression | undefined = ts.isCallExpression(node) ? node.expression : undefined;
    while (callee && (ts.isCallExpression(callee) || ts.isPropertyAccessExpression(callee))) {
      if (ts.isPropertyAccessExpression(callee) && ['skip', 'todo'].includes(callee.name.text)) return false;
      if (ts.isCallExpression(callee) && ts.isPropertyAccessExpression(callee.expression)) {
        const modifier = callee.expression.name.text;
        const [condition] = callee.arguments;
        if (modifier === 'skipIf' && condition && holdsInCi(condition, adapter)) return false;
        if (modifier === 'runIf' && condition && !holdsInCi(condition, adapter)) return false;
      }
      callee = callee.expression;
    }
  }
  return true;
}

function callsInCi(name: string, file: ts.SourceFile, adapter: string, helpers?: string[]) {
  const search = (node: ts.Node): boolean =>
    (ts.isCallExpression(node) && node.expression.getText() === name && runsInCi(node, adapter, helpers)) ||
    (ts.forEachChild(node, search) ?? false);
  return search(file);
}

function runsSuite(suite: string, testFiles: string[], adapter: string) {
  return testFiles.some(file => readFileSync(file, 'utf-8').includes(suite) && callsInCi(suite, parse(file), adapter));
}

const problems: string[] = [];
const gaps = new Set(
  KNOWN_GAPS.filter(gap => (STORAGE_TIERS.tier1 as readonly string[]).includes(gap.adapter)).map(
    gap => `${gap.adapter} ${gap.capability}`,
  ),
);

for (const adapter of STORAGE_TIERS.tier1) {
  const files = sourceFiles(adapter);
  const testFiles = files.filter(file => file.endsWith('.test.ts'));
  const suites = [SHARED_SUITE];

  for (const [domain, baseName] of Object.entries(DOMAINS)) {
    const baseFile = join(repoRoot, 'packages/core/src/storage/domains', domain, 'base.ts');
    const base = findClass([baseFile], node => node.name?.text === baseName);
    const members = findClass(
      files.filter(file => !file.endsWith('.test.ts')),
      extendsClass(baseName),
    );
    if (!base || !members) throw new Error(`Found no ${baseName} class for stores/${adapter}`);

    for (const [name, member] of base) {
      if (!isCapability(name, member)) continue;
      const isKnownGap = gaps.delete(`${adapter} ${name}`);
      if (hasCapability(name, members, base)) {
        if (isKnownGap) problems.push(`stores/${adapter} has ${name}: remove it from KNOWN_GAPS`);
        if (SEPARATE_SUITES[name]) suites.push(SEPARATE_SUITES[name]);
      } else if (!isKnownGap) {
        problems.push(`stores/${adapter} lacks ${name} (${domain})`);
      }
    }
  }

  for (const suite of suites) {
    if (!runsSuite(suite, testFiles, adapter)) problems.push(`stores/${adapter} doesn't run ${suite} in CI`);
  }
}

for (const gap of gaps) problems.push(`KNOWN_GAPS lists "${gap}", which is not a capability in core`);

if (problems.length > 0) {
  console.error(`Tier 1 storages must have every memory and workflows capability of core:\n`);
  for (const problem of problems) console.error(`- ${problem}`);
  console.error(`\nAdd what is missing, or add an entry to KNOWN_GAPS in scripts/adapter-tiers.ts.`);
  process.exit(1);
}
console.info(`All ${STORAGE_TIERS.tier1.length} tier 1 storages have every capability, except the known gaps.`);
