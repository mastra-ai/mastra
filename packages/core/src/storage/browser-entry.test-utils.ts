import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

/**
 * Loads a CommonJS graph into a fresh context that has only the globals a browser shares with
 * plain JavaScript: no `process`, `Buffer`, global `require` or Node built-ins. Only relative
 * imports between built chunks resolve.
 */
export function loadInBrowserLikeContext(entry: string): Record<string, unknown> {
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
