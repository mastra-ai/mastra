#!/usr/bin/env node

/**
 * affected-tests — given changed source files, find which test files are
 * transitively affected.
 *
 * Usage:
 *   node scripts/affected-tests.mjs <file> [file...]
 *   node scripts/affected-tests.mjs --git
 *   node scripts/affected-tests.mjs --git --json
 *   node scripts/affected-tests.mjs packages/core/src/storage/index.ts --verbose
 *
 * Builds a full module graph from all test files using madge, inverts it into
 * a reverse dependency index, then for each changed source file does a reverse
 * BFS to find all transitively-dependent test files.
 */

import { execFileSync, execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, relative, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cacheMadgeSpecifiers, openExtractionCache } from './affected-tests-cache.mjs';
import { collectSymbolAwareAffected, createLazySymbolIndex, parseFileText } from './affected-tests-symbols.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const { buildWorkspaceSourceAliases } = require('./workspace-source-aliases.cjs');

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const flags = {
  git: false,
  json: false,
  verbose: false,
  fileLevel: false,
  compareSymbols: false,
  ignoreTypeOnlySymbols: true,
  includeTypeOnlyTypeTests: true,
  warmCache: false,
  baseRef: null,
  help: false,
};
const positional = [];

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--git') flags.git = true;
  else if (arg === '--json') flags.json = true;
  else if (arg === '--verbose') flags.verbose = true;
  else if (arg === '--symbol-aware') flags.fileLevel = false;
  else if (arg === '--file-level') flags.fileLevel = true;
  else if (arg === '--compare-symbols') flags.compareSymbols = true;
  else if (arg === '--include-type-only-symbols') flags.ignoreTypeOnlySymbols = false;
  else if (arg === '--ignore-type-only-symbols') flags.ignoreTypeOnlySymbols = true;
  else if (arg === '--no-type-only-type-tests') flags.includeTypeOnlyTypeTests = false;
  else if (arg === '--warm-cache') flags.warmCache = true;
  else if (arg === '--base-ref' && i + 1 < args.length) flags.baseRef = args[++i];
  else if (arg.startsWith('--base-ref=')) flags.baseRef = arg.slice('--base-ref='.length);
  else if (arg === '--help' || arg === '-h') flags.help = true;
  else positional.push(arg);
}

if (flags.help) {
  console.log(`
affected-tests — find test files transitively affected by source changes

Usage:
  node scripts/affected-tests.mjs <file> [file...]   Explicit changed source files
  node scripts/affected-tests.mjs --git              Auto-detect from git diff

Options:
  --git                      Detect changed files via git diff (staged + unstaged + vs base)
  --base-ref <ref>           Git ref to compare changed files against for removed exports
  --json                     Output structured JSON instead of newline-separated paths
  --verbose                  Show dependency chain for each affected test
  --symbol-aware              Use symbol-aware barrel traversal for affected tests (default)
  --file-level                Use legacy file-level traversal instead of symbol-aware traversal
  --compare-symbols           Include file-level vs symbol-aware comparison in JSON output
  --include-type-only-symbols Include type-only edges in the main symbol traversal
  --ignore-type-only-symbols  Ignore type-only edges in the main symbol traversal (default)
  --no-type-only-type-tests   Disable the type-only follow-up pass for Vitest type-test files
  --warm-cache                Parse every graph node to warm the extraction cache before BFS
  -h, --help                  Show this help message

Examples:
  node scripts/affected-tests.mjs packages/core/src/storage/index.ts
  node scripts/affected-tests.mjs --git --json
  node scripts/affected-tests.mjs packages/memory/src/index.ts --verbose

Output (default):
  Newline-separated test file paths, pipeable to vitest:
    node scripts/affected-tests.mjs --git | xargs pnpm vitest run
`);
  process.exit(0);
}

if (!flags.git && positional.length === 0) {
  console.error('Error: provide at least one file path, or use --git to auto-detect changes.');
  console.error('Run with --help for usage information.');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Test file discovery
// ---------------------------------------------------------------------------

function discoverTestFiles() {
  // Use two patterns: '*.test.ts' catches top-level files (e.g. src/foo.test.ts)
  // and '**/*.test.ts' catches nested files. Dedupe via Set.
  // Also include .test.tsx and .spec.ts/.spec.tsx for completeness.
  const patterns = [
    '*.test.ts',
    '**/*.test.ts',
    '*.test.tsx',
    '**/*.test.tsx',
    '*.spec.ts',
    '**/*.spec.ts',
    '*.spec.tsx',
    '**/*.spec.tsx',
    '*.test-d.ts',
    '**/*.test-d.ts',
    '*.test-d.tsx',
    '**/*.test-d.tsx',
    '*.spec-d.ts',
    '**/*.spec-d.ts',
    '*.spec-d.tsx',
    '**/*.spec-d.tsx',
  ];

  const files = new Set();
  for (const pattern of patterns) {
    try {
      const output = execSync(`git ls-files '${pattern}'`, {
        cwd: ROOT,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      for (const line of output.trim().split('\n')) {
        if (!line) continue;
        // Exclude fixtures and node_modules
        if (line.includes('__fixtures__') || line.includes('/fixtures/') || line.includes('node_modules')) continue;
        files.add(line);
      }
    } catch {
      // git ls-files may fail silently for patterns with no matches
    }
  }

  return [...files];
}

// ---------------------------------------------------------------------------
// Git diff detection (--git mode)
// ---------------------------------------------------------------------------

function getGitChangedFiles() {
  const files = new Set();

  // Staged + unstaged changes
  try {
    const output = execSync('git diff --name-only HEAD', {
      cwd: ROOT,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    for (const line of output.trim().split('\n')) {
      if (line) files.add(line);
    }
  } catch {
    // No HEAD commit or no changes
  }

  // Also check untracked files
  try {
    const output = execSync('git ls-files --others --exclude-standard', {
      cwd: ROOT,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    for (const line of output.trim().split('\n')) {
      if (line) files.add(line);
    }
  } catch {
    // ignore
  }

  // Try diff against base branch (main) for PR-style detection
  try {
    const baseBranch = execSync('git merge-base HEAD main', {
      cwd: ROOT,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();

    if (baseBranch) {
      const output = execSync(`git diff --name-only ${baseBranch}`, {
        cwd: ROOT,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      for (const line of output.trim().split('\n')) {
        if (line) files.add(line);
      }
    }
  } catch {
    // No main branch or merge-base fails
  }

  // Filter to source files only (under src/, with code extensions)
  return [...files].filter(f => {
    if (f.includes('__fixtures__') || f.includes('/fixtures/') || f.includes('node_modules')) return false;
    if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(f)) return false;
    // Must be a source-like file (not a test file itself, not a config)
    if (f.includes('/src/') || f.match(/^[^/]+\/src\//)) return true;
    return false;
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const startTime = Date.now();

// Determine changed source files
let changedFiles;
if (flags.git) {
  changedFiles = getGitChangedFiles();
  if (changedFiles.length === 0) {
    if (flags.json) {
      console.log(JSON.stringify({ changedFiles: [], affectedTests: [], elapsed: 0 }));
    } else {
      console.error('No changed source files detected.');
    }
    process.exit(0);
  }
  if (!flags.json) {
    console.error(`Detected ${changedFiles.length} changed source file(s):`);
    for (const f of changedFiles) {
      console.error(`  ${f}`);
    }
    console.error('');
  }
} else {
  changedFiles = positional;
}

// Resolve to relative paths (relative to ROOT, matching madge's baseDir)
const changedRelative = changedFiles.map(f => relative(ROOT, resolve(ROOT, f)));

// Verify files exist
for (const rel of changedRelative) {
  if (!existsSync(resolve(ROOT, rel))) {
    console.error(`Warning: file does not exist: ${rel}`);
  }
}

if (!flags.json) {
  console.error('Discovering test files...');
}

const testFiles = discoverTestFiles();
if (!flags.json) {
  console.error(`Found ${testFiles.length} test files.`);
  console.error('Building module graph (this may take a moment)...');
}

// Build module graph via madge
const webpackConfigPath = resolve(__dirname, 'madge.webpack.config.cjs');

// madge is CJS — default import
const madge = (await import('madge')).default;

// Per-file extraction cache. What madge parses out of a file (its import
// specifiers) and what parseFile() extracts (exported names, symbol edges)
// depend only on the file's text and extension, so they are cached by content
// hash. Specifier resolution still runs live every time: it depends on the
// file set, package.json files and the alias table, not on one file's text.
const extractionCache = openExtractionCache(process.env.AFFECTED_TESTS_CACHE);
cacheMadgeSpecifiers(extractionCache);

const testAbsolutePaths = testFiles.map(f => resolve(ROOT, f));

const res = await madge(testAbsolutePaths, {
  baseDir: ROOT,
  webpackConfig: webpackConfigPath,
  fileExtensions: ['ts', 'tsx', 'js', 'jsx'],
});

const graph = await res.obj();

if (!flags.json) {
  const graphSize = Object.keys(graph).length;
  console.error(`Graph built: ${graphSize} nodes.`);
}

// ---------------------------------------------------------------------------
// Dist-leak guard
// ---------------------------------------------------------------------------

const distLeaks = [];
for (const node of Object.keys(graph)) {
  if (node.includes('/dist/')) {
    distLeaks.push(node);
  }
  const deps = graph[node] || [];
  for (const dep of deps) {
    if (dep.includes('/dist/')) {
      distLeaks.push(dep);
    }
  }
}

const uniqueLeaks = [...new Set(distLeaks)];
if (uniqueLeaks.length > 0) {
  const leakMsg = `Warning: ${uniqueLeaks.length} node(s) resolved to dist/ (resolution leak):\n${uniqueLeaks
    .slice(0, 10)
    .map(l => `  ${l}`)
    .join('\n')}${uniqueLeaks.length > 10 ? '\n  ...' : ''}`;
  if (flags.json) {
    // Will include in output
  } else {
    console.error(leakMsg);
  }
}

// ---------------------------------------------------------------------------
// Build reverse index
// ---------------------------------------------------------------------------

const reverseIndex = new Map(); // dep → Set of dependents

for (const [node, deps] of Object.entries(graph)) {
  for (const dep of deps) {
    if (!reverseIndex.has(dep)) {
      reverseIndex.set(dep, new Set());
    }
    reverseIndex.get(dep).add(node);
  }
}

// ---------------------------------------------------------------------------
// Symbol edge analysis (lazy per visited node)
// ---------------------------------------------------------------------------

function parseFile(root, file) {
  const fullPath = resolve(root, file);
  const parsed = extractionCache.get(fullPath, 'symbols', text => {
    const { exportedNames, moduleEdges, hasStarReexport, hasTopLevelSideEffects } = parseFileText(fullPath, file, text);
    return { exportedNames: [...exportedNames], moduleEdges, hasStarReexport, hasTopLevelSideEffects };
  });
  if (!parsed) {
    return { exportedNames: new Set(), moduleEdges: [], hasStarReexport: false, hasTopLevelSideEffects: false };
  }
  return {
    exportedNames: new Set(parsed.exportedNames),
    moduleEdges: parsed.moduleEdges,
    hasStarReexport: Boolean(parsed.hasStarReexport),
    hasTopLevelSideEffects: Boolean(parsed.hasTopLevelSideEffects),
  };
}

function resolveDefaultBaseRef() {
  if (flags.baseRef) return flags.baseRef;
  if (flags.git) {
    try {
      const mergeBase = execFileSync('git', ['merge-base', 'HEAD', 'main'], {
        cwd: ROOT,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (mergeBase) return mergeBase;
    } catch {
      // Fall through to HEAD.
    }
  }
  return 'HEAD';
}

function createPreviousFileInfoLoader(baseRef) {
  let baseCommitValid = false;
  if (baseRef) {
    try {
      execFileSync('git', ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], {
        cwd: ROOT,
        stdio: 'ignore',
      });
      baseCommitValid = true;
    } catch {
      baseCommitValid = false;
    }
  }

  const cache = new Map();
  return file => {
    if (cache.has(file)) return cache.get(file);
    if (!baseCommitValid) {
      cache.set(file, 'unavailable');
      return 'unavailable';
    }
    try {
      const listed = execFileSync('git', ['ls-tree', '--name-only', baseRef, '--', file], {
        cwd: ROOT,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (!listed) {
        cache.set(file, null);
        return null;
      }
      const text = execFileSync('git', ['show', `${baseRef}:${file}`], {
        cwd: ROOT,
        encoding: 'utf-8',
        maxBuffer: 1 << 28,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const parsed = parseFileText(resolve(ROOT, file), file, text);
      const info = {
        exportedNames: parsed.exportedNames,
        hasStarReexport: Boolean(parsed.hasStarReexport),
        hasTopLevelSideEffects: Boolean(parsed.hasTopLevelSideEffects),
      };
      cache.set(file, info);
      return info;
    } catch {
      cache.set(file, 'unavailable');
      return 'unavailable';
    }
  };
}

// ---------------------------------------------------------------------------
// Reverse BFS from each changed file
// ---------------------------------------------------------------------------

const testSet = new Set(testFiles);

function isVitestTypeTest(file) {
  return /\.(test|spec)-d\.tsx?$/.test(file);
}

function collectFileLevelAffected() {
  const affected = new Set();
  const chains = new Map(); // testFile → chain of files

  for (const changedFile of changedRelative) {
    if (testSet.has(changedFile)) {
      affected.add(changedFile);
    }

    // BFS through the reverse index starting from the changed file
    const visited = new Set();
    const queue = [changedFile];
    visited.add(changedFile);

    // For verbose mode, track parents
    const parent = new Map();
    parent.set(changedFile, null);

    while (queue.length > 0) {
      const current = queue.shift();
      const dependents = reverseIndex.get(current);
      if (!dependents) continue;

      for (const dependent of dependents) {
        if (visited.has(dependent)) continue;
        visited.add(dependent);
        parent.set(dependent, current);

        if (testSet.has(dependent)) {
          affected.add(dependent);
        }

        queue.push(dependent);
      }
    }

    // For verbose mode, reconstruct chains for affected tests found via this changed file
    if (flags.verbose) {
      for (const testFile of visited) {
        if (!testSet.has(testFile)) continue;
        if (chains.has(testFile)) continue; // already have a chain

        const chain = [];
        let node = testFile;
        while (node !== null) {
          chain.push(node);
          node = parent.get(node) ?? null;
        }
        chains.set(testFile, chain.reverse());
      }
    }
  }

  return { affected, chains };
}

const fileLevelResult = collectFileLevelAffected();
let symbolAwareResult = null;
let typeOnlyTypeTestResult = null;

if (!flags.fileLevel || flags.compareSymbols) {
  const aliasMap = buildWorkspaceSourceAliases(ROOT);
  const symbolIndex = createLazySymbolIndex({
    graph,
    root: ROOT,
    aliasMap,
    parseFile,
  });

  if (flags.warmCache) {
    for (const node of Object.keys(graph)) symbolIndex.getFileInfo(node);
  }

  const getPreviousFileInfo = createPreviousFileInfoLoader(resolveDefaultBaseRef());

  symbolAwareResult = collectSymbolAwareAffected({
    symbolIndex,
    reverseIndex,
    changedFiles: changedRelative,
    testSet,
    verbose: flags.verbose,
    ignoreTypeOnlySymbols: flags.ignoreTypeOnlySymbols,
    getPreviousFileInfo,
  });

  if (flags.includeTypeOnlyTypeTests && flags.ignoreTypeOnlySymbols) {
    typeOnlyTypeTestResult = collectSymbolAwareAffected({
      symbolIndex,
      reverseIndex,
      changedFiles: changedRelative,
      testSet,
      verbose: flags.verbose,
      ignoreTypeOnlySymbols: false,
      includeAffectedTest: isVitestTypeTest,
      getPreviousFileInfo,
    });

    for (const testFile of typeOnlyTypeTestResult.affected) {
      symbolAwareResult.affected.add(testFile);
      if (!symbolAwareResult.chains.has(testFile) && typeOnlyTypeTestResult.chains.has(testFile)) {
        symbolAwareResult.chains.set(testFile, typeOnlyTypeTestResult.chains.get(testFile));
      }
    }
  }
}

const selectedResult = flags.fileLevel ? fileLevelResult : symbolAwareResult;

// ---------------------------------------------------------------------------
// Guard: colocated tests the graph failed to reach
// ---------------------------------------------------------------------------

// A changed source file with a test at its colocated path, where that test
// imports the source, must select that test. When neither traversal finds it
// the graph itself is missing the edge — the failure mode behind #24218, where
// unmapped `.js` specifiers made whole packages look dependency-free and select
// zero tests. Deliberately narrow: the test must import the source (so
// same-named tests don't trip it) and must be missing from the file-level
// result too (so symbol-aware pruning, e.g. type-only-only imports, doesn't).
const testFileSet = new Set(testFiles);

// Matches every source extension the detector knows about, so specifiers and
// paths normalize the same way for `.js`, `.mjs` and `.mts` alike.
const SOURCE_EXT_RE = /\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;

function colocatedTestsFor(changedRel) {
  if (/\.(test|spec)\.(ts|tsx)$/.test(changedRel) || changedRel.endsWith('.test-d.ts')) return [];
  const withoutExt = changedRel.replace(SOURCE_EXT_RE, '');
  const dir = dirname(withoutExt);
  const base = withoutExt.slice(dir === '.' ? 0 : dir.length + 1);
  const prefixes = dir === '.' ? [''] : [`${dir}/`, `${dir}/__tests__/`, `${dir}/tests/`];
  const found = [];
  for (const prefix of prefixes) {
    for (const suffix of ['.test.ts', '.test.tsx', '.spec.ts', '.spec.tsx']) {
      const candidate = `${prefix}${base}${suffix}`;
      if (testFileSet.has(candidate)) found.push(candidate);
    }
  }
  return found;
}

// Repository-relative path a relative import points at, extensionless, or
// undefined when the specifier is bare or aliased and so cannot be mapped
// without the workspace alias table.
function resolveRelativeSpecifier(testRel, specifier) {
  const noExt = specifier.replace(SOURCE_EXT_RE, '');
  if (!noExt.startsWith('./') && !noExt.startsWith('../')) return undefined;
  const target = resolve(dirname(resolve(ROOT, testRel)), noExt);
  return relative(ROOT, target).split(sep).join('/');
}

function importsSource(testRel, changedRel) {
  const changedNoExt = changedRel.replace(SOURCE_EXT_RE, '');
  const changedBase = changedNoExt.split('/').pop();
  // Parse rather than pattern-match: a string literal that happens to contain
  // an import statement must not count, and side-effect imports have no `from`.
  const { moduleEdges } = parseFile(ROOT, testRel);
  return moduleEdges.some(({ moduleName }) => {
    const resolved = resolveRelativeSpecifier(testRel, moduleName);
    // Relative imports are matched on their resolved path, so a same-named
    // module elsewhere in the repo cannot pass for the changed source.
    if (resolved !== undefined) return resolved === changedNoExt;
    // Aliased imports fall back to the module basename.
    return moduleName.replace(SOURCE_EXT_RE, '').split('/').pop() === changedBase;
  });
}

const unreachableColocated = [];
for (const changedRel of changedRelative) {
  for (const testRel of colocatedTestsFor(changedRel)) {
    if (fileLevelResult.affected.has(testRel) || selectedResult.affected.has(testRel)) continue;
    if (!importsSource(testRel, changedRel)) continue;
    unreachableColocated.push({ changed: changedRel, test: testRel });
  }
}

if (unreachableColocated.length > 0) {
  const details = unreachableColocated
    .map(({ changed, test }) => `  ${changed}\n    is imported by ${test}, but that test was not selected`)
    .join('\n');
  console.error(
    `Error: ${unreachableColocated.length} colocated test(s) not selected for changed source file(s):\n\n` +
      `${details}\n\n` +
      'The module graph is missing the edge between them, so this selection is incomplete. ' +
      'Check that scripts/madge.webpack.config.cjs can resolve the specifier style these files use.',
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

extractionCache.save();

const elapsed = Date.now() - startTime;
const affectedSorted = [...selectedResult.affected].sort();

if (flags.json) {
  const output = {
    changedFiles: changedFiles,
    affectedTests: affectedSorted,
    count: affectedSorted.length,
    elapsed: `${elapsed}ms`,
    graphNodes: Object.keys(graph).length,
    testFiles: testFiles.length,
  };
  if (!flags.fileLevel) {
    output.symbolAware = true;
    output.ignoreTypeOnlySymbols = flags.ignoreTypeOnlySymbols;
    output.typeOnlyTypeTests = Boolean(typeOnlyTypeTestResult);
  }
  if (flags.compareSymbols && symbolAwareResult) {
    const fileLevelAffected = [...fileLevelResult.affected].sort();
    const symbolAwareAffected = [...symbolAwareResult.affected].sort();
    const fileLevelSet = new Set(fileLevelAffected);
    const symbolAwareSet = new Set(symbolAwareAffected);
    const removedTests = fileLevelAffected.filter(testFile => !symbolAwareSet.has(testFile));
    const addedTests = symbolAwareAffected.filter(testFile => !fileLevelSet.has(testFile));

    output.symbolComparison = {
      ignoreTypeOnlySymbols: flags.ignoreTypeOnlySymbols,
      fileLevelCount: fileLevelAffected.length,
      symbolAwareCount: symbolAwareAffected.length,
      removedCount: removedTests.length,
      addedCount: addedTests.length,
      removedTests,
      addedTests,
      symbolAwareAffectedTests: symbolAwareAffected,
    };
  }
  if (uniqueLeaks.length > 0) {
    output.distLeaks = uniqueLeaks;
  }
  if (flags.verbose) {
    output.chains = {};
    for (const [testFile, chain] of selectedResult.chains) {
      output.chains[testFile] = chain;
    }
  }
  console.log(JSON.stringify(output, null, 2));
} else if (flags.verbose) {
  console.error(`\n${affectedSorted.length} affected test(s) found in ${elapsed}ms:\n`);
  for (const testRel of affectedSorted) {
    const chain = selectedResult.chains.get(testRel) || [];
    console.log(`${testRel}`);
    if (chain.length > 1) {
      console.log(`  chain: ${chain.join(' → ')}`);
    }
    console.log('');
  }
} else {
  for (const testRel of affectedSorted) {
    console.log(testRel);
  }
}
