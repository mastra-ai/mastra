import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const distDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../dist');
const specifier = '@mastra/core/storage/trace-query-text';
// Node resolves the package's own name through its `exports` map, so these paths come from
// `package.json` exactly as a consumer would get them, not from hardcoded `dist` paths.
const require = createRequire(import.meta.url);

/**
 * Loads a CommonJS graph into a fresh context that has only the globals a browser shares with
 * plain JavaScript: no `process`, `Buffer`, global `require` or Node built-ins. Only relative
 * imports between built chunks resolve.
 */
function loadInBrowserLikeContext(entry: string): Record<string, unknown> {
  const context = vm.createContext({ console });
  const cache = new Map<string, { exports: unknown }>();
  const load = (file: string): unknown => {
    const cached = cache.get(file);
    if (cached) return cached.exports;
    const module = { exports: {} };
    cache.set(file, module);
    const wrapper = vm.runInContext(
      `(function (exports, require, module) {${readFileSync(file, 'utf8')}\n})`,
      context,
      {
        filename: file,
      },
    ) as (exports: unknown, require: (specifier: string) => unknown, module: { exports: unknown }) => void;
    wrapper(
      module.exports,
      dependency => {
        if (!dependency.startsWith('.')) throw new Error(`Browser bundle cannot load '${dependency}' (from ${file})`);
        const base = path.resolve(path.dirname(file), dependency);
        const resolved = ['', '.cjs', '.js'].map(suffix => base + suffix).find(existsSync);
        if (!resolved) throw new Error(`Cannot resolve '${dependency}' from ${file}`);
        return load(resolved);
      },
      module,
    );
    return module.exports;
  };
  return load(entry) as Record<string, unknown>;
}

// Studio imports this entry in the browser to normalize trace search text the same way Core storage does.
describe.skipIf(!existsSync(path.join(distDir, 'index.js')))(`${specifier} build output`, () => {
  it('resolves through the package exports for import and require', () => {
    expect(fileURLToPath(import.meta.resolve(specifier))).toBe(path.join(distDir, 'storage/trace-query-text.js'));
    expect(require.resolve(specifier)).toBe(path.join(distDir, 'storage/trace-query-text.cjs'));
  });

  it('normalizes trace query text without Node globals or built-ins', () => {
    const { normalizeTraceQueryText } = loadInBrowserLikeContext(require.resolve(specifier)) as {
      normalizeTraceQueryText: (text: string) => string;
    };
    expect(normalizeTraceQueryText('  This answer is INCORRECT.  ')).toBe('this answer is incorrect');
    expect(normalizeTraceQueryText('\u0130stanbul ΟΔΟΣ')).toBe('istanbul οδοσ');
    expect(normalizeTraceQueryText('cafe\u0301 -- naïve')).toBe('café naïve');
  });

  it('matches the normalization used by Core storage', async () => {
    const { normalizeTraceQueryText: browserNormalize } = await import(import.meta.resolve(specifier));
    const { normalizeTraceQueryText: storageNormalize } = await import('./domains/observability/trace-query');
    for (const text of ['Hello, World!', 'İstanbul ΟΔΟΣ', 'cafe\u0301', 'snake_case-and.dots']) {
      expect(browserNormalize(text)).toBe(storageNormalize(text));
    }
  });

  it('really has no Node globals in that context', () => {
    expect(() => loadInBrowserLikeContext(path.join(distDir, 'storage/index.cjs'))).toThrow();
  });
});
