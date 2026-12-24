import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exports as resolveExports } from 'resolve.exports';

type PackageJSON = {
  exports?: Record<string, string>;
};

async function readPackageJSON(pkgPath: string) {
  const packageJSONBuffer = await readFile(pkgPath, 'utf8');
  return JSON.parse(packageJSONBuffer) as PackageJSON;
}

function getDtsFile(pkg: PackageJSON, key: string): string | null {
  const exports = resolveExports(pkg, key, {
    conditions: ['types'],
  });

  const dtsFile = (exports || []).find(f => f.endsWith('.d.ts'));

  return dtsFile ?? null;
}

// Newer `ai` releases emit namespace re-exports with inline `type` modifiers
// (e.g. `export { type output_Output as Output }`), which embedTypes mangles
// into invalid syntax. Modifiers are redundant in a .d.ts, so drop them.
function stripInlineTypeModifiers(dts: string): string {
  return dts.replace(/^(\s*export \{)([^}]*)(\};?)$/gm, (_, open: string, body: string, close: string) => {
    return `${open}${body.replace(/(^|,)(\s*)type\s+(?=[\w$])/g, '$1$2')}${close}`;
  });
}

// ai@7.1+ splits its declarations into hashed chunks (e.g. `index.d.ts` only re-exports from
// `./index-eqhP8EHS.js`). Copy every chunk an entry reaches next to the copied entry so
// embedTypes can roll them up; otherwise every re-exported type silently resolves to `any`.
async function copyDtsChunks(
  aiDtsPath: string,
  targetDtsPath: string,
  dts: string,
  copied: Set<string>,
): Promise<void> {
  const relativeImport = /^(?:import|export)\b[^;]*?\bfrom\s+['"](\.\.?\/[^'"]+)['"]/gm;
  for (const [, specifier] of dts.matchAll(relativeImport)) {
    const chunk = specifier!.replace(/\.(m|c)?js$/, '.d.$1ts');
    const target = join(dirname(targetDtsPath), chunk);
    if (copied.has(target)) {
      continue;
    }
    copied.add(target);

    const source = join(dirname(aiDtsPath), chunk);
    const chunkDts = await readFile(source, 'utf8');
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, stripInlineTypeModifiers(chunkDts));
    await copyDtsChunks(source, target, chunkDts, copied);
  }
}

export async function copyAIDtsFiles(): Promise<{ dtsFiles: string[]; chunkFiles: string[] }> {
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));

  const aiPkgDir = join(rootDir, 'node_modules', 'ai');
  const aiPkgJSON = await readPackageJSON(join(aiPkgDir, 'package.json'));
  const currentPkgJSON = await readPackageJSON(join(rootDir, 'package.json'));

  if (!aiPkgJSON.exports) {
    throw new Error('ai package.json does not have any exports');
  }

  const dtsFiles = [];
  const chunkFiles = new Set<string>();
  for (const key of Object.keys(aiPkgJSON.exports)) {
    if (!key.startsWith('.')) {
      continue;
    }
    const aiDtsFile = getDtsFile(aiPkgJSON, key);
    const currentDtsFile = getDtsFile(currentPkgJSON, key);

    if (!aiDtsFile || !currentDtsFile) {
      continue;
    }

    const targetDtsPath = join(rootDir, currentDtsFile);
    dtsFiles.push(targetDtsPath);
    const aiDtsPath = join(aiPkgDir, aiDtsFile);
    const dts = await readFile(aiDtsPath, 'utf8');
    await writeFile(targetDtsPath, stripInlineTypeModifiers(dts));
    await copyDtsChunks(aiDtsPath, targetDtsPath, dts, chunkFiles);
  }

  return { dtsFiles, chunkFiles: [...chunkFiles] };
}
