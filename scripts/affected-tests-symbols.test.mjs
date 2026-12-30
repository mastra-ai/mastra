import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SYMBOL_ALL,
  collectSymbolAwareAffected,
  createLazySymbolIndex,
  initialSymbolsForFile,
  nextSymbolsForEdges,
  parseFileText,
} from './affected-tests-symbols.mjs';

function buildFixture(files, graph) {
  const reverseIndex = new Map();
  for (const [node, deps] of Object.entries(graph)) {
    for (const dep of deps) {
      if (!reverseIndex.has(dep)) reverseIndex.set(dep, new Set());
      reverseIndex.get(dep).add(node);
    }
  }
  const parsedFiles = [];
  const symbolIndex = createLazySymbolIndex({
    graph,
    root: '/repo',
    aliasMap: [],
    parseFile: (root, file) => {
      parsedFiles.push(file);
      return parseFileText(`${root}/${file}`, file, files[file] ?? '');
    },
  });
  return { reverseIndex, symbolIndex, parsedFiles };
}

test('export * forwards only the changed named symbols across barrels (never default or sibling exports)', () => {
  const files = {
    'src/a.ts': 'export const Alpha = 1; export default function def() {}',
    'src/b.ts': 'export const Beta = 2;',
    'src/barrel.ts': "export * from './a';\nexport * from './b';",
    'src/uses-alpha.test.ts': "import { Alpha } from './barrel';",
    'src/uses-beta.test.ts': "import { Beta } from './barrel';",
    'src/uses-default.test.ts': "import def from './barrel';",
    'src/uses-namespace.test.ts': "import * as all from './barrel';",
  };
  const graph = {
    'src/a.ts': [],
    'src/b.ts': [],
    'src/barrel.ts': ['src/a.ts', 'src/b.ts'],
    'src/uses-alpha.test.ts': ['src/barrel.ts'],
    'src/uses-beta.test.ts': ['src/barrel.ts'],
    'src/uses-default.test.ts': ['src/barrel.ts'],
    'src/uses-namespace.test.ts': ['src/barrel.ts'],
  };
  const { reverseIndex, symbolIndex } = buildFixture(files, graph);
  const testSet = new Set([
    'src/uses-alpha.test.ts',
    'src/uses-beta.test.ts',
    'src/uses-default.test.ts',
    'src/uses-namespace.test.ts',
  ]);

  const { affected } = collectSymbolAwareAffected({
    symbolIndex,
    reverseIndex,
    changedFiles: ['src/a.ts'],
    testSet,
  });

  assert.deepEqual([...affected].sort(), ['src/uses-alpha.test.ts', 'src/uses-namespace.test.ts']);
});

test('export * chained through multiple barrels preserves symbol precision', () => {
  const files = {
    'src/domains/notifications/index.ts': 'export class NotificationStore {}',
    'src/domains/boards/index.ts': 'export class BoardStore {}',
    'src/domains/index.ts': "export * from './notifications';\nexport * from './boards';",
    'src/storage/index.ts': "export * from '../domains';",
    'src/notif.test.ts': "import { NotificationStore } from './storage';",
    'src/board.test.ts': "import { BoardStore } from './storage';",
  };
  const graph = {
    'src/domains/notifications/index.ts': [],
    'src/domains/boards/index.ts': [],
    'src/domains/index.ts': ['src/domains/notifications/index.ts', 'src/domains/boards/index.ts'],
    'src/storage/index.ts': ['src/domains/index.ts'],
    'src/notif.test.ts': ['src/storage/index.ts'],
    'src/board.test.ts': ['src/storage/index.ts'],
  };
  const { reverseIndex, symbolIndex } = buildFixture(files, graph);
  const testSet = new Set(['src/notif.test.ts', 'src/board.test.ts']);

  const { affected } = collectSymbolAwareAffected({
    symbolIndex,
    reverseIndex,
    changedFiles: ['src/domains/notifications/index.ts'],
    testSet,
  });

  assert.deepEqual([...affected], ['src/notif.test.ts']);
});

test('export * as ns affects only consumers of ns', () => {
  const files = {
    'src/a.ts': 'export const foo = 1;',
    'src/b.ts': 'export const bar = 2;',
    'src/barrel.ts': "export * as nsA from './a';\nexport { bar } from './b';",
    'src/uses-ns.test.ts': "import { nsA } from './barrel';",
    'src/uses-bar.test.ts': "import { bar } from './barrel';",
  };
  const graph = {
    'src/a.ts': [],
    'src/b.ts': [],
    'src/barrel.ts': ['src/a.ts', 'src/b.ts'],
    'src/uses-ns.test.ts': ['src/barrel.ts'],
    'src/uses-bar.test.ts': ['src/barrel.ts'],
  };
  const { reverseIndex, symbolIndex } = buildFixture(files, graph);
  const testSet = new Set(['src/uses-ns.test.ts', 'src/uses-bar.test.ts']);

  const { affected } = collectSymbolAwareAffected({
    symbolIndex,
    reverseIndex,
    changedFiles: ['src/a.ts'],
    testSet,
  });

  assert.deepEqual([...affected], ['src/uses-ns.test.ts']);
});

test('editing a barrel that contains export * starts with SYMBOL_ALL', () => {
  const files = {
    'src/a.ts': 'export const Alpha = 1;',
    'src/barrel.ts': "export const Direct = 2;\nexport * from './a';",
    'src/uses-alpha.test.ts': "import { Alpha } from './barrel';",
  };
  const graph = {
    'src/a.ts': [],
    'src/barrel.ts': ['src/a.ts'],
    'src/uses-alpha.test.ts': ['src/barrel.ts'],
  };
  const { reverseIndex, symbolIndex } = buildFixture(files, graph);
  assert.equal(initialSymbolsForFile(symbolIndex, 'src/barrel.ts'), SYMBOL_ALL);

  const { affected } = collectSymbolAwareAffected({
    symbolIndex,
    reverseIndex,
    changedFiles: ['src/barrel.ts'],
    testSet: new Set(['src/uses-alpha.test.ts']),
  });
  assert.deepEqual([...affected], ['src/uses-alpha.test.ts']);
});

test('lazy symbol index parses only nodes reached by the reverse BFS', () => {
  const files = {
    'src/touched.ts': 'export const x = 1;',
    'src/touched.test.ts': "import { x } from './touched';",
    'src/unrelated-1.ts': 'export const u1 = 1;',
    'src/unrelated-2.ts': "import { u1 } from './unrelated-1'; export const u2 = u1;",
    'src/unrelated.test.ts': "import { u2 } from './unrelated-2';",
  };
  const graph = {
    'src/touched.ts': [],
    'src/touched.test.ts': ['src/touched.ts'],
    'src/unrelated-1.ts': [],
    'src/unrelated-2.ts': ['src/unrelated-1.ts'],
    'src/unrelated.test.ts': ['src/unrelated-2.ts'],
  };
  const { reverseIndex, symbolIndex, parsedFiles } = buildFixture(files, graph);

  const { affected } = collectSymbolAwareAffected({
    symbolIndex,
    reverseIndex,
    changedFiles: ['src/touched.ts'],
    testSet: new Set(['src/touched.test.ts', 'src/unrelated.test.ts']),
  });

  assert.deepEqual([...affected], ['src/touched.test.ts']);
  assert.deepEqual(parsedFiles.sort(), ['src/touched.test.ts', 'src/touched.ts']);
  assert.equal(symbolIndex.parsedCount, 2);
});

test('export type * is ignored when ignoreTypeOnlySymbols is true and followed when false', () => {
  const parsed = parseFileText('/repo/barrel.ts', 'barrel.ts', "export type * from './types';");
  assert.equal(parsed.hasStarReexport, true);
  assert.deepEqual(parsed.moduleEdges, [{ moduleName: './types', kind: 'reexport-all', typeOnly: true }]);

  assert.equal(nextSymbolsForEdges(parsed.moduleEdges, new Set(['MyType']), { ignoreTypeOnlySymbols: true }), null);
  assert.deepEqual(
    [...nextSymbolsForEdges(parsed.moduleEdges, new Set(['MyType']), { ignoreTypeOnlySymbols: false })],
    ['MyType'],
  );
});

test('importing a changed symbol taints only the importer own exports, not unrelated barrel siblings', () => {
  const files = {
    'src/notifications.ts': 'export class NotificationsMock {}',
    'src/mock.ts':
      "import { NotificationsMock } from './notifications';\nexport class MockStore { n = new NotificationsMock(); }",
    'src/base.ts': 'export class StorageDomain {}',
    'src/storage.ts': "export * from './mock';\nexport * from './base';",
    'src/mock.test.ts': "import { MockStore } from './storage';",
    'src/boards.test.ts': "import { StorageDomain } from './storage';",
  };
  const graph = {
    'src/notifications.ts': [],
    'src/mock.ts': ['src/notifications.ts'],
    'src/base.ts': [],
    'src/storage.ts': ['src/mock.ts', 'src/base.ts'],
    'src/mock.test.ts': ['src/storage.ts'],
    'src/boards.test.ts': ['src/storage.ts'],
  };
  const { reverseIndex, symbolIndex } = buildFixture(files, graph);
  const testSet = new Set(['src/mock.test.ts', 'src/boards.test.ts']);

  const { affected } = collectSymbolAwareAffected({
    symbolIndex,
    reverseIndex,
    changedFiles: ['src/notifications.ts'],
    testSet,
  });

  assert.deepEqual([...affected], ['src/mock.test.ts']);
});

test('parseFileText captures default function/class exports and destructured variable exports', () => {
  const parsed = parseFileText(
    '/repo/exports.ts',
    'exports.ts',
    [
      'export default function MyFn() {}',
      'export const { alpha, beta: renamed } = source;',
      'export const [first, second] = tuple;',
    ].join('\n'),
  );
  assert.deepEqual([...parsed.exportedNames].sort(), ['alpha', 'default', 'first', 'renamed', 'second']);
});

test('removed exports in a changed file still select tests importing the removed name via export *', () => {
  const files = {
    'src/a.ts': 'export const Keep = 1;',
    'src/b.ts': 'export const Other = 2;',
    'src/barrel.ts': "export * from './a';\nexport * from './b';",
    'src/removed.test.ts': "import { Removed } from './barrel';",
    'src/other.test.ts': "import { Other } from './barrel';",
  };
  const graph = {
    'src/a.ts': [],
    'src/b.ts': [],
    'src/barrel.ts': ['src/a.ts', 'src/b.ts'],
    'src/removed.test.ts': ['src/barrel.ts'],
    'src/other.test.ts': ['src/barrel.ts'],
  };
  const { reverseIndex, symbolIndex } = buildFixture(files, graph);
  const testSet = new Set(['src/removed.test.ts', 'src/other.test.ts']);

  const { affected } = collectSymbolAwareAffected({
    symbolIndex,
    reverseIndex,
    changedFiles: ['src/a.ts'],
    testSet,
    getPreviousFileInfo: file =>
      file === 'src/a.ts'
        ? parseFileText('/repo/src/a.ts', 'src/a.ts', 'export const Keep = 1;\nexport const Removed = 2;')
        : null,
  });

  assert.deepEqual([...affected], ['src/removed.test.ts']);

  // If the previous revision cannot be read, broaden conservatively to all symbols.
  const fallback = collectSymbolAwareAffected({
    symbolIndex,
    reverseIndex,
    changedFiles: ['src/a.ts'],
    testSet,
    getPreviousFileInfo: () => 'unavailable',
  });
  assert.deepEqual([...fallback.affected].sort(), ['src/other.test.ts', 'src/removed.test.ts']);
});

test('dynamic import(), require(), and vi.mock() alongside a static named import treat the module as all-symbol', () => {
  const files = {
    'src/a.ts': 'export const Alpha = 1;',
    'src/b.ts': 'export const Beta = 2;',
    'src/barrel.ts': "export * from './a';\nexport * from './b';",
    'src/mixed-import.test.ts':
      "import { Beta } from './barrel';\nexport async function run() { const m = await import('./barrel'); return [Beta, m.Alpha]; }",
    'src/mixed-require.test.ts':
      "import { Beta } from './barrel';\nexport function run() { const m = require('./barrel'); return [Beta, m.Alpha]; }",
    'src/mixed-vimock.test.ts': "import { Beta } from './barrel';\nvi.mock('./barrel', () => ({ Alpha: 9, Beta }));",
    'src/static-only.test.ts': "import { Beta } from './barrel';",
  };
  const graph = {
    'src/a.ts': [],
    'src/b.ts': [],
    'src/barrel.ts': ['src/a.ts', 'src/b.ts'],
    'src/mixed-import.test.ts': ['src/barrel.ts'],
    'src/mixed-require.test.ts': ['src/barrel.ts'],
    'src/mixed-vimock.test.ts': ['src/barrel.ts'],
    'src/static-only.test.ts': ['src/barrel.ts'],
  };
  const { reverseIndex, symbolIndex } = buildFixture(files, graph);
  const testSet = new Set([
    'src/mixed-import.test.ts',
    'src/mixed-require.test.ts',
    'src/mixed-vimock.test.ts',
    'src/static-only.test.ts',
  ]);

  const { affected } = collectSymbolAwareAffected({
    symbolIndex,
    reverseIndex,
    changedFiles: ['src/a.ts'],
    testSet,
  });

  assert.deepEqual([...affected].sort(), [
    'src/mixed-import.test.ts',
    'src/mixed-require.test.ts',
    'src/mixed-vimock.test.ts',
  ]);
});

test('top-level side effects in a star-reexported module broaden propagation through barrels', () => {
  const files = {
    'src/state.ts': 'export const state = { flag: false };',
    'src/a.ts': "import { state } from './state';\nstate.flag = true;\nexport const Alpha = 1;",
    'src/b.ts': "import { state } from './state';\nexport const readFlag = () => state.flag;",
    'src/barrel.ts': "export * from './a';\nexport * from './b';",
    'src/observes-flag.test.ts': "import { readFlag } from './barrel';",
  };
  const graph = {
    'src/state.ts': [],
    'src/a.ts': ['src/state.ts'],
    'src/b.ts': ['src/state.ts'],
    'src/barrel.ts': ['src/a.ts', 'src/b.ts'],
    'src/observes-flag.test.ts': ['src/barrel.ts'],
  };
  const { reverseIndex, symbolIndex } = buildFixture(files, graph);
  const testSet = new Set(['src/observes-flag.test.ts']);

  const { affected } = collectSymbolAwareAffected({
    symbolIndex,
    reverseIndex,
    changedFiles: ['src/a.ts'],
    testSet,
  });

  assert.deepEqual([...affected], ['src/observes-flag.test.ts']);
});

test('verbose chain reconstruction terminates on export * cycles', () => {
  const files = {
    'src/leaf.ts': 'export const Alpha = 1;',
    'src/b1.ts': "export * from './leaf';\nexport * from './b2';",
    'src/b2.ts': "export * from './b1';",
    'src/cycle.test.ts': "import { Alpha } from './b2';",
  };
  const graph = {
    'src/leaf.ts': [],
    'src/b1.ts': ['src/leaf.ts', 'src/b2.ts'],
    'src/b2.ts': ['src/b1.ts'],
    'src/cycle.test.ts': ['src/b2.ts'],
  };
  const { reverseIndex, symbolIndex } = buildFixture(files, graph);

  const { affected, chains } = collectSymbolAwareAffected({
    symbolIndex,
    reverseIndex,
    changedFiles: ['src/leaf.ts'],
    testSet: new Set(['src/cycle.test.ts']),
    verbose: true,
  });

  assert.deepEqual([...affected], ['src/cycle.test.ts']);
  assert.deepEqual(chains.get('src/cycle.test.ts'), ['src/leaf.ts', 'src/b1.ts', 'src/b2.ts', 'src/cycle.test.ts']);
});

test('TypeScript ESM .js specifiers resolve to .ts graph deps alongside extensionless imports', () => {
  const files = {
    'src/a.ts': 'export const Alpha = 1;',
    'src/b.ts': 'export const Beta = 2;',
    'src/barrel.ts': "export * from './a.js';\nexport * from './b.js';",
    'src/mixed.test.ts': "import { Beta } from './barrel';\nimport { Alpha } from './barrel.js';",
    'src/beta-only.test.ts': "import { Beta } from './barrel.js';",
  };
  const graph = {
    'src/a.ts': [],
    'src/b.ts': [],
    'src/barrel.ts': ['src/a.ts', 'src/b.ts'],
    'src/mixed.test.ts': ['src/barrel.ts'],
    'src/beta-only.test.ts': ['src/barrel.ts'],
  };
  const { reverseIndex, symbolIndex } = buildFixture(files, graph);

  const { affected } = collectSymbolAwareAffected({
    symbolIndex,
    reverseIndex,
    changedFiles: ['src/a.ts'],
    testSet: new Set(['src/mixed.test.ts', 'src/beta-only.test.ts']),
  });

  assert.deepEqual([...affected], ['src/mixed.test.ts']);
});
