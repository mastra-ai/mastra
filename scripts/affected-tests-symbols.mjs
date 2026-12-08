/**
 * Pure symbol-edge extraction and lazy reverse-BFS traversal for scripts/affected-tests.mjs.
 */

import { resolve, dirname, join } from 'node:path';
import ts from 'typescript-classic';

export const SYMBOL_ALL = '*';
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const JS_TO_TS_EXTENSIONS = {
  '.js': ['.ts', '.tsx', '.js', '.jsx'],
  '.jsx': ['.tsx', '.jsx'],
  '.mjs': ['.mts', '.ts', '.mjs'],
  '.cjs': ['.cts', '.ts', '.cjs'],
};

function toRel(root, filePath) {
  return filePath.replace(`${root}/`, '').replaceAll('\\', '/');
}

function normalizeRel(filePath) {
  return filePath.replaceAll('\\', '/').replace(/^\.\//, '');
}

function scriptKindFor(file) {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (file.endsWith('.js') || file.endsWith('.mjs') || file.endsWith('.cjs')) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function hasModifier(node, kind) {
  return Boolean(node.modifiers?.some(modifier => modifier.kind === kind));
}

function collectBindingNames(name, out) {
  if (ts.isIdentifier(name)) {
    out.push(name.text);
    return;
  }
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) collectBindingNames(element.name, out);
    }
  }
}

function exportedDeclarationNames(node) {
  if (!hasModifier(node, ts.SyntaxKind.ExportKeyword)) return [];
  // `export default function MyFn()` / `export default class MyCls` only exports `default`,
  // not a named `MyFn` / `MyCls` binding.
  if (hasModifier(node, ts.SyntaxKind.DefaultKeyword)) return ['default'];

  const names = [];
  if (ts.isVariableStatement(node)) {
    for (const declaration of node.declarationList.declarations) {
      collectBindingNames(declaration.name, names);
    }
    return names;
  }

  if (
    (ts.isFunctionDeclaration(node) ||
      ts.isClassDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isEnumDeclaration(node) ||
      ts.isModuleDeclaration(node)) &&
    node.name &&
    ts.isIdentifier(node.name)
  ) {
    names.push(node.name.text);
  }

  return names;
}

function isTopLevelSideEffectStatement(statement) {
  if (ts.isImportDeclaration(statement)) return !statement.importClause;
  if (
    ts.isExportDeclaration(statement) ||
    ts.isExportAssignment(statement) ||
    ts.isInterfaceDeclaration(statement) ||
    ts.isTypeAliasDeclaration(statement) ||
    ts.isFunctionDeclaration(statement) ||
    ts.isEnumDeclaration(statement) ||
    ts.isModuleDeclaration(statement) ||
    ts.isVariableStatement(statement) ||
    ts.isEmptyStatement(statement)
  ) {
    return false;
  }
  if (ts.isClassDeclaration(statement)) {
    return statement.members.some(member => ts.isClassStaticBlockDeclaration(member));
  }
  return true;
}

function addNamedEdge(edges, moduleName, kind, names, typeOnly = false) {
  if (names.length === 0) return;
  edges.push({ moduleName, kind, names, typeOnly });
}

export function parseFileText(fullPath, file, text) {
  const source = ts.createSourceFile(fullPath, text, ts.ScriptTarget.Latest, true, scriptKindFor(file));
  const exportedNames = new Set();
  const moduleEdges = [];
  const dynamicAllModules = new Set();
  let hasStarReexport = false;
  let hasTopLevelSideEffects = false;

  for (const statement of source.statements) {
    if (isTopLevelSideEffectStatement(statement)) hasTopLevelSideEffects = true;
    for (const name of exportedDeclarationNames(statement)) exportedNames.add(name);

    if (ts.isExportAssignment(statement)) {
      exportedNames.add('default');
      continue;
    }

    if (ts.isExportDeclaration(statement)) {
      if (!statement.moduleSpecifier || !ts.isStringLiteralLike(statement.moduleSpecifier)) {
        if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
          for (const element of statement.exportClause.elements) exportedNames.add(element.name.text);
        }
        continue;
      }

      const moduleName = statement.moduleSpecifier.text;
      const typeOnly = Boolean(statement.isTypeOnly);
      if (!statement.exportClause) {
        // `export * from './x'` forwards only the changed named exports of './x' (never `default`),
        // instead of tainting every unrelated export of this barrel.
        hasStarReexport = true;
        moduleEdges.push({ moduleName, kind: 'reexport-all', typeOnly });
        continue;
      }

      if (ts.isNamespaceExport(statement.exportClause)) {
        // `export * as ns from './x'` affects only consumers of `ns`.
        const exported = statement.exportClause.name.text;
        exportedNames.add(exported);
        moduleEdges.push({ moduleName, kind: 'reexport-namespace', names: [exported], typeOnly });
        continue;
      }

      const valueNames = [];
      const typeNames = [];
      for (const element of statement.exportClause.elements) {
        const name = {
          imported: (element.propertyName ?? element.name).text,
          exported: element.name.text,
        };
        exportedNames.add(name.exported);
        if (typeOnly || element.isTypeOnly) typeNames.push(name);
        else valueNames.push(name);
      }
      if (valueNames.length > 0)
        moduleEdges.push({ moduleName, kind: 'reexport-named', names: valueNames, typeOnly: false });
      if (typeNames.length > 0)
        moduleEdges.push({ moduleName, kind: 'reexport-named', names: typeNames, typeOnly: true });
      continue;
    }

    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)) continue;

    const moduleName = statement.moduleSpecifier.text;
    const importClause = statement.importClause;
    if (!importClause) {
      moduleEdges.push({ moduleName, kind: 'all', typeOnly: false });
      continue;
    }

    if (importClause.name) {
      addNamedEdge(moduleEdges, moduleName, 'import-named', ['default'], Boolean(importClause.isTypeOnly));
    }

    if (!importClause.namedBindings) continue;

    if (ts.isNamespaceImport(importClause.namedBindings)) {
      moduleEdges.push({ moduleName, kind: 'all', typeOnly: Boolean(importClause.isTypeOnly) });
      continue;
    }

    const valueNames = [];
    const typeNames = [];
    for (const element of importClause.namedBindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (importClause.isTypeOnly || element.isTypeOnly) typeNames.push(imported);
      else valueNames.push(imported);
    }
    addNamedEdge(moduleEdges, moduleName, 'import-named', valueNames, false);
    addNamedEdge(moduleEdges, moduleName, 'import-named', typeNames, true);
  }

  const DYNAMIC_MODULE_CALLS = new Set(['mock', 'doMock', 'unmock', 'doUnmock', 'importActual', 'importMock']);

  // Record dynamic `import('./x')`, `require('./x')`, and `vi.mock('./x')` / `jest.mock('./x')`
  // calls with string-literal specifiers as all-symbol edges so a file that mixes static named
  // imports with dynamic loads or module mocks of the same module still depends on every export.
  function visitDynamicImports(node) {
    if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteralLike(node.arguments[0])) {
      const expr = node.expression;
      const isDynamicModuleCall =
        expr.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(expr) && expr.text === 'require') ||
        (ts.isPropertyAccessExpression(expr) &&
          ts.isIdentifier(expr.expression) &&
          (expr.expression.text === 'vi' || expr.expression.text === 'jest') &&
          DYNAMIC_MODULE_CALLS.has(expr.name.text));
      if (isDynamicModuleCall) {
        const moduleName = node.arguments[0].text;
        if (!dynamicAllModules.has(moduleName)) {
          dynamicAllModules.add(moduleName);
          moduleEdges.push({ moduleName, kind: 'all', typeOnly: false });
        }
      }
    }
    ts.forEachChild(node, visitDynamicImports);
  }
  visitDynamicImports(source);

  return { exportedNames, moduleEdges, hasStarReexport, hasTopLevelSideEffects };
}

function candidateFiles(base) {
  const candidates = [];
  const mappedExts = Object.entries(JS_TO_TS_EXTENSIONS).find(([ext]) => base.endsWith(ext));
  if (mappedExts) {
    const stem = base.slice(0, -mappedExts[0].length);
    for (const ext of mappedExts[1]) candidates.push(`${stem}${ext}`);
  } else if (EXTENSIONS.some(ext => base.endsWith(ext))) {
    candidates.push(base);
  }
  for (const ext of EXTENSIONS) candidates.push(`${base}${ext}`);
  for (const ext of EXTENSIONS) candidates.push(join(base, `index${ext}`));
  return candidates;
}

export function resolveModuleToGraphDep(root, fromFile, moduleName, deps, aliasMap) {
  const depSet = new Set(deps);
  let basePath = null;

  if (moduleName.startsWith('.')) {
    basePath = resolve(root, dirname(fromFile), moduleName);
  } else {
    const matchingAlias = aliasMap
      .filter(alias => moduleName === alias.name || (!alias.exact && moduleName.startsWith(`${alias.name}/`)))
      .sort((a, b) => b.name.length - a.name.length)[0];

    if (matchingAlias) {
      const suffix = moduleName === matchingAlias.name ? '' : moduleName.slice(matchingAlias.name.length + 1);
      basePath = join(matchingAlias.target, suffix);
    }
  }

  if (!basePath) return null;

  for (const candidate of candidateFiles(basePath)) {
    const rel = normalizeRel(toRel(root, candidate));
    if (depSet.has(rel)) return rel;
  }

  return null;
}

function edgeKey(from, to) {
  return `${from}\0${to}`;
}

/**
 * Lazy symbol index: parses each file's AST and resolves its module edges only when the
 * reverse BFS actually visits that file, instead of parsing all ~20k nodes in the graph.
 */
export function createLazySymbolIndex({ graph, root, aliasMap, parseFile }) {
  const parsedNodes = new Set();
  const fileSymbols = new Map();
  const edges = new Map();

  function ensureNode(node) {
    if (parsedNodes.has(node)) return;
    parsedNodes.add(node);

    const parsed = parseFile(root, node);
    fileSymbols.set(node, {
      exportedNames: parsed.exportedNames,
      hasStarReexport: Boolean(parsed.hasStarReexport),
      hasTopLevelSideEffects: Boolean(parsed.hasTopLevelSideEffects),
    });

    const deps = graph[node] || [];
    const matchedDeps = new Set();
    for (const moduleEdge of parsed.moduleEdges) {
      const dep = resolveModuleToGraphDep(root, node, moduleEdge.moduleName, deps, aliasMap);
      if (!dep) continue;
      matchedDeps.add(dep);
      const key = edgeKey(node, dep);
      if (!edges.has(key)) edges.set(key, []);
      edges.get(key).push(moduleEdge);
    }

    for (const dep of deps) {
      if (matchedDeps.has(dep)) continue;
      edges.set(edgeKey(node, dep), [{ kind: 'all', typeOnly: false }]);
    }
  }

  return {
    all: SYMBOL_ALL,
    get parsedCount() {
      return parsedNodes.size;
    },
    getFileInfo(node) {
      ensureNode(node);
      return (
        fileSymbols.get(node) ?? { exportedNames: new Set(), hasStarReexport: false, hasTopLevelSideEffects: false }
      );
    },
    getEdges(from, to) {
      ensureNode(from);
      return edges.get(edgeKey(from, to)) ?? [{ kind: 'all', typeOnly: false }];
    },
  };
}

export function isAllSymbols(symbols) {
  return symbols === SYMBOL_ALL;
}

export function initialSymbolsForFile(symbolIndex, file, previousInfo = null) {
  if (previousInfo === 'unavailable') return SYMBOL_ALL;
  const info = symbolIndex.getFileInfo(file);
  if (
    info.hasStarReexport ||
    info.hasTopLevelSideEffects ||
    previousInfo?.hasStarReexport ||
    previousInfo?.hasTopLevelSideEffects
  ) {
    return SYMBOL_ALL;
  }
  const combined = new Set(info.exportedNames);
  if (previousInfo?.exportedNames) {
    for (const name of previousInfo.exportedNames) combined.add(name);
  }
  if (combined.size) return combined;
  return SYMBOL_ALL;
}

export function nextSymbolsForEdges(edges, currentSymbols, options) {
  const nextSymbols = new Set();
  const resolveBodySymbols = options.bodySymbols ?? (() => SYMBOL_ALL);

  for (const edge of edges) {
    if (options.ignoreTypeOnlySymbols && edge.typeOnly) continue;

    if (edge.kind === 'all') {
      return resolveBodySymbols();
    }

    if (edge.kind === 'reexport-all') {
      if (isAllSymbols(currentSymbols)) return SYMBOL_ALL;
      for (const symbol of currentSymbols) {
        if (symbol !== 'default') nextSymbols.add(symbol);
      }
      continue;
    }

    if (edge.kind === 'reexport-namespace') {
      if (isAllSymbols(currentSymbols) || currentSymbols.size > 0) {
        for (const name of edge.names ?? []) nextSymbols.add(name);
      }
      continue;
    }

    if (edge.kind === 'import-named') {
      const importsChangedSymbol = isAllSymbols(currentSymbols) || edge.names?.some(name => currentSymbols.has(name));
      if (importsChangedSymbol) {
        const body = resolveBodySymbols();
        if (isAllSymbols(body)) return SYMBOL_ALL;
        for (const symbol of body) nextSymbols.add(symbol);
      }
      continue;
    }

    if (edge.kind === 'reexport-named') {
      for (const name of edge.names ?? []) {
        const imported = typeof name === 'string' ? name : name.imported;
        const exported = typeof name === 'string' ? name : name.exported;
        if (isAllSymbols(currentSymbols) || currentSymbols.has(imported)) {
          nextSymbols.add(exported);
        }
      }
    }
  }

  return nextSymbols.size > 0 ? nextSymbols : null;
}

function symbolStateKey(file, symbols) {
  return JSON.stringify([file, isAllSymbols(symbols) ? SYMBOL_ALL : [...symbols].sort()]);
}

function addSymbolState(seenSymbolsByFile, file, symbols) {
  const current = seenSymbolsByFile.get(file);

  if (isAllSymbols(symbols)) {
    if (isAllSymbols(current)) return null;
    seenSymbolsByFile.set(file, SYMBOL_ALL);
    return SYMBOL_ALL;
  }

  if (isAllSymbols(current)) return null;

  if (!current) {
    seenSymbolsByFile.set(file, new Set(symbols));
    return new Set(symbols);
  }

  const newSymbols = new Set([...symbols].filter(symbol => !current.has(symbol)));
  if (newSymbols.size === 0) return null;
  for (const symbol of newSymbols) current.add(symbol);
  return newSymbols;
}

export function collectSymbolAwareAffected({
  symbolIndex,
  reverseIndex,
  changedFiles,
  testSet,
  verbose = false,
  ignoreTypeOnlySymbols = true,
  includeAffectedTest = () => true,
  getPreviousFileInfo = () => null,
}) {
  const affected = new Set();
  const chains = new Map();
  const seenSymbolsByFile = new Map();
  const parentByState = new Map();
  const fileByState = new Map();
  const queue = [];

  for (const changedFile of changedFiles) {
    const previousInfo = getPreviousFileInfo(changedFile);
    const symbols = addSymbolState(
      seenSymbolsByFile,
      changedFile,
      initialSymbolsForFile(symbolIndex, changedFile, previousInfo),
    );
    if (!symbols) continue;

    const key = symbolStateKey(changedFile, symbols);
    parentByState.set(key, null);
    fileByState.set(key, changedFile);
    queue.push({ file: changedFile, symbols, key });
  }

  while (queue.length > 0) {
    const current = queue.shift();
    if (testSet.has(current.file) && includeAffectedTest(current.file)) {
      affected.add(current.file);
      if (verbose && !chains.has(current.file)) {
        const chain = [];
        const visitedKeys = new Set();
        let key = current.key;
        while (key !== null && !visitedKeys.has(key)) {
          visitedKeys.add(key);
          chain.push(fileByState.get(key));
          key = parentByState.get(key) ?? null;
        }
        chains.set(current.file, chain.reverse());
      }
    }

    const dependents = reverseIndex.get(current.file);
    if (!dependents) continue;

    for (const dependent of dependents) {
      const nextSymbols = nextSymbolsForEdges(symbolIndex.getEdges(dependent, current.file), current.symbols, {
        ignoreTypeOnlySymbols,
        bodySymbols: () => initialSymbolsForFile(symbolIndex, dependent),
      });
      if (!nextSymbols) continue;

      const symbolsToQueue = addSymbolState(seenSymbolsByFile, dependent, nextSymbols);
      if (!symbolsToQueue) continue;

      const key = symbolStateKey(dependent, symbolsToQueue);
      if (!parentByState.has(key)) {
        parentByState.set(key, current.key);
        fileByState.set(key, dependent);
      }
      queue.push({ file: dependent, symbols: symbolsToQueue, key });
    }
  }

  return { affected, chains };
}
