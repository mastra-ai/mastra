import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadInBrowserLikeContext } from './browser-entry.test-utils';

const distDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../dist');
const specifier = '@mastra/core/storage/trace-query-text';
// Node resolves the package's own name through its `exports` map, so these paths come from
// `package.json` exactly as a consumer would get them, not from hardcoded `dist` paths.
const require = createRequire(import.meta.url);

// Studio imports this entry in the browser to normalize trace search text the same way Core storage does.
describe(`${specifier} build output`, () => {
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
