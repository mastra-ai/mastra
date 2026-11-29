import { readFileSync, existsSync, statSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { dirname, resolve, relative } from 'node:path';
const root = resolve('mastracode/factory-ui/src');
const moved = new Set(readFileSync('.scratch/session-parity/move-list.txt', 'utf8').trim().split('\n'));
const files = execSync(`rg --files ${root} ${resolve('mastracode/factory-ui/e2e')} -g '*.ts' -g '*.tsx'`)
  .toString()
  .trim()
  .split('\n');
const exts = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'];
const res = (from, s) => {
  if (!s.startsWith('.')) return;
  const b = resolve(dirname(from), s);
  for (const e of exts) {
    const p = b + e;
    if (existsSync(p) && statSync(p).isFile()) return p;
  }
};
const used = new Map();
for (const f of files) {
  const rel = relative(root, f);
  if (moved.has(rel)) continue;
  const src = readFileSync(f, 'utf8');
  for (const m of src.matchAll(/(?:import|export)\s+(type\s+)?([^'"]*?)\s*from\s+['"]([^'"]+)['"]/g)) {
    const t = res(f, m[3]);
    if (!t) continue;
    const tr = relative(root, t);
    if (!moved.has(tr)) continue;
    const names = (m[2].match(/\{([^}]*)\}/)?.[1] ?? m[2])
      .split(',')
      .map(
        s =>
          s
            .trim()
            .replace(/^type\s+/, '')
            .split(/\s+as\s+/)[0],
      )
      .filter(Boolean);
    if (!used.has(tr)) used.set(tr, new Set());
    names.forEach(n => used.get(tr).add(n));
  }
}
for (const [k, v] of used) console.log(k, '=>', [...v].join(', '));
console.log(used.size, 'moved modules consumed by non-moved files');
