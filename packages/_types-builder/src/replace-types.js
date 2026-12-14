// Typescript tooling really sucks so we are going to do some transfomrations ourselves
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { join, dirname, relative, resolve, extname, sep } from 'node:path';
import { Project, SyntaxKind } from 'ts-morph';
import { getPackageInfo } from 'local-pkg';
import { pathToFileURL } from 'node:url';
import { exports as resolveExports } from 'resolve.exports';

function getPackageName(moduleSpecifier) {
  if (moduleSpecifier.startsWith('.') || moduleSpecifier.startsWith('/')) {
    return null;
  }

  if (moduleSpecifier.startsWith('@')) {
    return moduleSpecifier.split('/').slice(0, 2).join('/');
  }

  return moduleSpecifier.split('/')[0];
}

function getTypesPackageName(packageName) {
  if (packageName.startsWith('@')) {
    return `@types/${packageName.slice(1).replace('/', '__')}`;
  }

  return `@types/${packageName}`;
}

function matchesBundledPackage(moduleSpecifier, bundledPackage) {
  const packageName = getPackageName(moduleSpecifier);
  if (!packageName) {
    return false;
  }

  if (bundledPackage.endsWith('/*')) {
    return packageName.startsWith(bundledPackage.slice(0, -1));
  }

  return packageName === bundledPackage || getTypesPackageName(packageName) === bundledPackage;
}

async function getPackageRootPath(packageName, parentPath) {
  let rootPath;

  try {
    let options;
    if (parentPath) {
      if (!parentPath.startsWith('file://')) {
        parentPath = pathToFileURL(extname(parentPath) ? dirname(parentPath) : parentPath).href;
      }

      options = {
        paths: [parentPath],
      };
    }

    const pkg = await getPackageInfo(packageName, options);
    rootPath = pkg?.rootPath ?? null;
  } catch {
    rootPath = null;
  }

  return rootPath;
}

async function isFile(file) {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

function getModuleSpecifiers(sourceFile) {
  const moduleSpecifiers = [];

  sourceFile.getStatements().forEach(statement => {
    if (statement.getKind() === SyntaxKind.ImportDeclaration) {
      moduleSpecifiers.push(/** @type {import('ts-morph').ImportDeclaration} */ (statement).getModuleSpecifier());
    }

    if (statement.getKind() === SyntaxKind.ExportDeclaration) {
      const moduleSpecifier = /** @type {import('ts-morph').ExportDeclaration} */ (statement).getModuleSpecifier();
      if (moduleSpecifier) {
        moduleSpecifiers.push(moduleSpecifier);
      }
    }
  });

  sourceFile.getDescendantsOfKind(SyntaxKind.ImportType).forEach(importType => {
    const arg = importType.getArgument();
    if (arg.getKind() === SyntaxKind.LiteralType) {
      moduleSpecifiers.push(/** @type {import('ts-morph').LiteralTypeNode} */ (arg).getLiteral());
    }
  });

  return moduleSpecifiers;
}

export function isRelativeSpecifier(moduleSpecifier) {
  return (
    moduleSpecifier === '.' ||
    moduleSpecifier === '..' ||
    moduleSpecifier.startsWith('./') ||
    moduleSpecifier.startsWith('../')
  );
}

const runtimeExtensionRegex = /\.(?:[cm]?js|json)$|\.d\.[cm]?ts$/;

async function resolveManifestTarget(directory, target) {
  const file = join(directory, target);
  let candidates;
  if (/\.d\.[cm]?ts$/.test(file)) {
    candidates = [file];
  } else if (/\.(?:[cm]?js|jsx)$/.test(file)) {
    candidates = [file.replace(/\.(?:(m|c)?js|jsx)$/, (_, m = '') => `.d.${m}ts`)];
  } else {
    candidates = [`${file}.d.ts`, join(file, 'index.d.ts')];
  }
  for (const candidate of candidates) {
    if (await isFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export async function resolveDirectoryDeclaration(directory) {
  // As in TypeScript, the first non-empty of a directory's package.json `typings`, `types` and `main` wins over
  // its index. Only that field is tried: when it does not resolve, TypeScript falls back to the index, not the next field.
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  } catch {}
  const target = [manifest?.typings, manifest?.types, manifest?.main].find(field => typeof field === 'string' && field);
  if (target) {
    const resolved = await resolveManifestTarget(directory, target);
    if (resolved) {
      return resolved;
    }
  }

  const index = join(directory, 'index.d.ts');
  return (await isFile(index)) ? index : null;
}

export async function resolveRelativeDeclaration(moduleSpecifier, fromFile) {
  if (!isRelativeSpecifier(moduleSpecifier)) {
    return null;
  }

  const resolvedSpecifier = resolve(dirname(fromFile), moduleSpecifier);
  const candidates = [];
  let isExtensionless = false;

  if (moduleSpecifier.endsWith('.d.ts') || moduleSpecifier.endsWith('.d.cts') || moduleSpecifier.endsWith('.d.mts')) {
    candidates.push(resolvedSpecifier);
  } else if (moduleSpecifier.endsWith('.js') || moduleSpecifier.endsWith('.mjs') || moduleSpecifier.endsWith('.cjs')) {
    candidates.push(resolvedSpecifier.replace(/\.(mjs|cjs|js)$/, '.d.ts'));
    candidates.push(resolvedSpecifier.replace(/\.(mjs|cjs|js)$/, '.d.mts'));
    candidates.push(resolvedSpecifier.replace(/\.(mjs|cjs|js)$/, '.d.cts'));
  } else {
    isExtensionless = true;
    // Like TypeScript: `.`, `..` and a trailing slash only name a directory; otherwise a file wins over a
    // directory of the same name. Extensionless imports never resolve to `.d.mts`/`.d.cts`.
    if (!(moduleSpecifier === '.' || moduleSpecifier === '..' || moduleSpecifier.endsWith('/'))) {
      candidates.push(`${resolvedSpecifier}.d.ts`);
      if (extname(moduleSpecifier)) {
        candidates.push(resolvedSpecifier);
      }
    }
  }

  for (const candidate of candidates) {
    if (await isFile(candidate)) {
      return candidate;
    }
  }

  return isExtensionless ? resolveDirectoryDeclaration(resolvedSpecifier) : null;
}

/**
 * Run-scoped state shared by every `replaceTypes` call of one `generateTypes` run.
 *
 * Every bundled package version gets its own `_types/<name>@<version>` directory, so each destination file
 * has one source and is copied once per run, by whichever top-level file reaches it first.
 */
export function createReplaceTypesState() {
  return {
    /** @type {Set<string>} destination files already copied this run */
    visited: new Set(),
    /** @type {Map<string, Promise<any>>} copy plan per source file + destination root */
    plans: new Map(),
    /** @type {Map<string, Promise<any>>} bundled specifier resolution per specifier + resolver directory */
    resolutions: new Map(),
    /** @type {Map<string, string>} last content this run wrote to each path */
    written: new Map(),
    /** @type {Set<string>} directories this run already created */
    dirs: new Set(),
  };
}

async function ensureDir(dir, state) {
  if (state.dirs.has(dir)) {
    return;
  }
  await mkdir(dir, { recursive: true });
  state.dirs.add(dir);
}

async function writeIfChanged(file, content, state) {
  if (state.written.get(file) === content) {
    return;
  }
  await writeFile(file, content);
  state.written.set(file, content);
}

// Same escaping as ts-morph's StringLiteral#setLiteralValue (StringUtils.escapeForWithinString).
function escapeForWithinString(value, quote) {
  return value.replaceAll(quote, `\\${quote}`).replace(/(\r?\n)/g, '\\$1');
}

function parseDeclaration(file, code) {
  return new Project().createSourceFile(file, code, { overwrite: true });
}

function getBundledSpecifiers(sourceFile, bundledPackages) {
  return getModuleSpecifiers(sourceFile).filter(moduleSpecifier =>
    Array.from(bundledPackages).some(pkg => matchesBundledPackage(moduleSpecifier.getLiteralValue(), pkg)),
  );
}

async function resolveBundledSpecifier(specifier, resolverParentFile, rootDir, state) {
  const parentDir = extname(resolverParentFile) ? dirname(resolverParentFile) : resolverParentFile;
  const key = `${specifier}\0${parentDir}`;
  let resolution = state.resolutions.get(key);
  if (!resolution) {
    resolution = resolveBundledSpecifierUncached(specifier, resolverParentFile, rootDir);
    state.resolutions.set(key, resolution);
  }
  return resolution;
}

async function resolveBundledSpecifierUncached(specifier, resolverParentFile, rootDir) {
  const pkgName = getPackageName(specifier);
  if (!pkgName) {
    return null;
  }

  let sourcePkgName = pkgName;
  let sourcePkgRootPath = await getPackageRootPath(pkgName, resolverParentFile);
  let typesFiles;

  if (sourcePkgRootPath) {
    const pkgJson = JSON.parse(await readFile(join(sourcePkgRootPath, 'package.json'), 'utf8'));
    const exportSpecifier =
      pkgJson.name && pkgJson.name !== pkgName ? specifier.replace(pkgName, pkgJson.name) : specifier;
    typesFiles = resolveExports(pkgJson, exportSpecifier, {
      conditions: ['types'],
    });
    if (!pkgJson.exports) {
      const subpath = specifier.slice(pkgName.length + 1);
      const typesEntry = subpath || pkgJson.types || pkgJson.typings;
      if (typesEntry) {
        typesFiles = [typesEntry];
      }
    }
  }

  if (!typesFiles || typesFiles.length === 0) {
    const typesPkgName = getTypesPackageName(pkgName);
    const typesPkgRootPath = await getPackageRootPath(typesPkgName, resolverParentFile);
    if (!typesPkgRootPath) {
      return null;
    }

    sourcePkgName = typesPkgName;
    sourcePkgRootPath = typesPkgRootPath;
    const pkgJson = JSON.parse(await readFile(join(sourcePkgRootPath, 'package.json'), 'utf8'));
    typesFiles = pkgJson.types ? [pkgJson.types] : resolveExports(pkgJson, typesPkgName, { conditions: ['types'] });
  }

  if (!typesFiles || typesFiles.length === 0) {
    return null;
  }

  const sourceTypesPath =
    (await resolveRelativeDeclaration(`./${typesFiles[0]}`, join(sourcePkgRootPath, 'package.json'))) ??
    join(sourcePkgRootPath, typesFiles[0]);
  const sourcePackage = JSON.parse(await readFile(join(sourcePkgRootPath, 'package.json'), 'utf8'));

  // Keyed by the installed package, not the import specifier: two versions of one package must not overwrite
  // each other, and an npm alias shares the copy of the version it points to. (#28732)

  const destName = sourcePackage.version
    ? `${sourcePackage.name ?? sourcePkgName}@${sourcePackage.version}`
    : sourcePkgName;

  const destTypesRoot = join(rootDir, 'dist', '_types', destName.replace('/', '_'));

  return {
    sourcePkgRootPath,
    sourceTypesPath,
    destTypesRoot,
    destTypesPath: join(destTypesRoot, relative(sourcePkgRootPath, sourceTypesPath)),
    // Legacy CommonJS declarations must not inherit the consuming package's ESM mode.
    packageJson: JSON.stringify({ type: sourcePackage.type ?? 'commonjs' }),
  };
}

function specifierEdit(moduleSpecifier, value) {
  const quote = moduleSpecifier.getText()[0] === "'" ? "'" : '"';
  return {
    start: moduleSpecifier.getStart() + 1,
    end: moduleSpecifier.getEnd() - 1,
    text: escapeForWithinString(value, quote),
  };
}

export function applyEdits(text, edits) {
  // Apply from the end of the file so earlier offsets stay valid. `edits` is in collection order, not source order.
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  }
  return text;
}

/**
 * NodeNext cannot resolve extensionless or directory specifiers (`'..'`, `import("./sub")`), so consumers silently
 * get `any` under skipLibCheck. Points each relative specifier at the declaration TypeScript resolves it to, as
 * its runtime `.js` path. `fromFile` is where the specifiers resolve; copies keep the same relative layout. (#33178)
 */
async function planRelativeSpecifiers(sourceFile, fromFile) {
  const edits = [];
  for (const moduleSpecifier of getModuleSpecifiers(sourceFile)) {
    const value = moduleSpecifier.getLiteralValue();
    if (!isRelativeSpecifier(value) || runtimeExtensionRegex.test(value)) {
      continue;
    }

    const declaration = await resolveRelativeDeclaration(value, fromFile);
    if (!declaration || !/\.d\.[cm]?ts$/.test(declaration)) {
      continue;
    }

    let runtimePath = relative(dirname(fromFile), declaration)
      .split(sep)
      .join('/')
      .replace(/\.d\.([cm]?)ts$/, '.$1js');
    if (!runtimePath.startsWith('./') && !runtimePath.startsWith('../')) {
      runtimePath = './' + runtimePath;
    }
    edits.push(specifierEdit(moduleSpecifier, runtimePath));
  }
  return edits;
}

/**
 * Resolves every bundled import of `sourceFile` and returns the specifier edits plus the bundled declaration
 * graphs that have to be copied, in import order.
 */
async function planBundledReferences(sourceFile, fileDir, resolverParentFile, rootDir, bundledPackages, state) {
  const specifiers = getBundledSpecifiers(sourceFile, bundledPackages);
  const steps = [];
  const edits = [];
  for (const moduleSpecifier of specifiers) {
    const resolution = await resolveBundledSpecifier(
      moduleSpecifier.getLiteralValue(),
      resolverParentFile,
      rootDir,
      state,
    );
    if (!resolution) {
      continue;
    }
    steps.push(resolution);

    // Module specifiers must always use POSIX separators ('/'), but path.relative()
    // returns OS-native separators (backslashes on Windows). Without this normalization,
    // generated .d.ts files contain unresolvable specifiers like '..\_types\...' that
    // break `moduleResolution: "bundler"` on Windows. On POSIX, sep === '/' so this is a no-op.
    let relativeImport = relative(fileDir, resolution.destTypesPath)
      .split(sep)
      .join('/')
      .replace(/\.d\.([cm]?)ts$/, '.$1js');
    if (!relativeImport.startsWith('.')) {
      relativeImport = './' + relativeImport;
    }

    edits.push(specifierEdit(moduleSpecifier, relativeImport));
  }

  return { edits, steps };
}

async function getCopyPlan(sourceFilePath, sourceRootDir, destRootDir, rootDir, bundledPackages, state) {
  const key = `${sourceFilePath}\0${sourceRootDir}\0${destRootDir}`;
  let plan = state.plans.get(key);
  if (!plan) {
    plan = buildCopyPlan(sourceFilePath, sourceRootDir, destRootDir, rootDir, bundledPackages, state);
    state.plans.set(key, plan);
  }
  return plan;
}

async function buildCopyPlan(sourceFilePath, sourceRootDir, destRootDir, rootDir, bundledPackages, state) {
  const destFilePath = join(destRootDir, relative(sourceRootDir, sourceFilePath));
  const code = await readFile(sourceFilePath, 'utf8');
  const sourceFile = parseDeclaration(sourceFilePath, code);

  const bundled = await planBundledReferences(
    sourceFile,
    dirname(destFilePath),
    sourceFilePath,
    rootDir,
    bundledPackages,
    state,
  );
  const relativeEdits = await planRelativeSpecifiers(sourceFile, sourceFilePath);

  const relativeChildren = [];
  for (const moduleSpecifier of getModuleSpecifiers(sourceFile)) {
    const referencedFile = await resolveRelativeDeclaration(moduleSpecifier.getLiteralValue(), sourceFilePath);
    if (referencedFile && resolve(referencedFile).startsWith(resolve(sourceRootDir))) {
      relativeChildren.push(referencedFile);
    }
  }

  return {
    destFilePath,
    text: applyEdits(code, [...bundled.edits, ...relativeEdits]),
    steps: bundled.steps,
    relativeChildren,
  };
}

async function copyBundledDependencies(steps, rootDir, bundledPackages, state) {
  for (const step of steps) {
    await ensureDir(step.destTypesRoot, state);
    await writeIfChanged(join(step.destTypesRoot, 'package.json'), step.packageJson, state);
    await copyDeclarationGraph(
      step.sourceTypesPath,
      step.sourcePkgRootPath,
      step.destTypesRoot,
      rootDir,
      bundledPackages,
      state,
    );
  }
}

async function copyDeclarationGraph(sourceFilePath, sourceRootDir, destRootDir, rootDir, bundledPackages, state) {
  // Keyed by destination: pnpm can install one package version at several paths (one per peer-dependency set),
  // and all of them share one `_types` copy.
  const destFilePath = join(destRootDir, relative(sourceRootDir, sourceFilePath));
  if (state.visited.has(destFilePath)) {
    return;
  }

  state.visited.add(destFilePath);

  const plan = await getCopyPlan(sourceFilePath, sourceRootDir, destRootDir, rootDir, bundledPackages, state);
  await ensureDir(dirname(plan.destFilePath), state);

  if (plan.steps.length) {
    await copyBundledDependencies(plan.steps, rootDir, bundledPackages, state);
  }
  await writeIfChanged(plan.destFilePath, plan.text, state);

  for (const referencedFile of plan.relativeChildren) {
    await copyDeclarationGraph(referencedFile, sourceRootDir, destRootDir, rootDir, bundledPackages, state);
  }
}

export async function replaceTypes(file, rootDir, bundledPackages, state = createReplaceTypesState()) {
  const code = await readFile(file, 'utf8');
  const sourceFile = parseDeclaration(file, code);
  const bundled = await planBundledReferences(sourceFile, dirname(file), file, rootDir, bundledPackages, state);
  const edits = [...bundled.edits, ...(await planRelativeSpecifiers(sourceFile, file))];

  if (edits.length === 0) {
    return;
  }

  await copyBundledDependencies(bundled.steps, rootDir, bundledPackages, state);
  await writeIfChanged(file, applyEdits(code, edits), state);
}
