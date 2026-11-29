// Moves SessionView's closure into playground-ui and rewires imports on both sides.
import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { dirname, resolve, relative } from 'node:path';

const repo = resolve('.');
const fuSrc = resolve('mastracode/factory-ui/src');
const fuRoot = resolve('mastracode/factory-ui');
const domains = resolve(fuSrc, 'ui/domains');
const destRoot = resolve('packages/playground-ui/src/domains/factory/session/thread');
const pkgPrefix = '@mastra/playground-ui/domains/factory/session/thread';

const moveList = readFileSync('.scratch/session-parity/move-list.txt', 'utf8').trim().split('\n');
const moved = new Set(moveList.map(r => resolve(fuSrc, r)));
const exts = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'];
const res = (from, s) => {
  if (!s.startsWith('.')) return;
  const b = resolve(dirname(from), s);
  for (const e of exts) {
    const p = b + e;
    if (existsSync(p) && statSync(p).isFile()) return p;
  }
};
const importRe = /((?:import|export)\s[^'"]*?from\s+|import\(\s*|vi\.mock\(\s*)(['"])([^'"]+)\2/g;

// Tests in the view dirs move when every relative import lands in the move set and they use no MSW/fixtures.
const viewDirs = ['chat', 'search', 'workspace-viewer'].map(d => resolve(domains, d));
const tests = execSync(`rg --files ${viewDirs.join(' ')} -g '*.test.ts' -g '*.test.tsx'`)
  .toString()
  .trim()
  .split('\n');
const movedTests = [];
for (const t of tests) {
  const src = readFileSync(t, 'utf8');
  if (/from ['"]msw/.test(src)) continue;
  let ok = true;
  for (const m of src.matchAll(importRe)) {
    if (!m[3].startsWith('.')) continue;
    const target = res(t, m[3]);
    if (!target || !moved.has(target)) ok = false;
  }
  if (ok) movedTests.push(t);
}
for (const t of movedTests) moved.add(t);

const destOf = f => resolve(destRoot, relative(domains, f));
const pkgSpecOf = f => `${pkgPrefix}/${relative(domains, f)}`.replace(/\.(ts|tsx)$/, '').replace(/\/index$/, '');

// Self-imports of playground-ui become `@/` paths inside the package.
const selfMap = [
  [/^@mastra\/playground-ui\/components\//, '@/ds/components/'],
  [/^@mastra\/playground-ui\/icons\//, '@/ds/icons/'],
  [/^@mastra\/playground-ui\/primitives\//, '@/ds/primitives/'],
  [/^@mastra\/playground-ui\/keyboard\//, '@/lib/keyboard/'],
  [/^@mastra\/playground-ui\/utils\//, '@/utils/'],
  [/^@mastra\/playground-ui\/domains\//, '@/domains/'],
];
const serverMap = new Map([
  ['@mastra/factory/provider-display-name', '@internal/factory-contract'],
  ['@mastra/factory/routes/config', '@internal/factory-contract'],
  ['@mastra/factory/run-error', '@internal/factory-contract'],
  ['@mastra/factory/default-thinking-level', '@internal/factory-contract'],
]);

// 1. Rewrite non-moved factory-ui files that import moved ones.
const allFu = execSync(`rg --files ${fuSrc} ${resolve(fuRoot, 'e2e')} -g '*.ts' -g '*.tsx'`)
  .toString()
  .trim()
  .split('\n');
let consumerEdits = 0;
for (const f of allFu) {
  if (moved.has(f)) continue;
  const src = readFileSync(f, 'utf8');
  const out = src.replace(importRe, (all, pre, q, spec) => {
    const target = res(f, spec);
    if (!target || !moved.has(target)) return all;
    return `${pre}${q}${pkgSpecOf(target)}${q}`;
  });
  if (out !== src) {
    writeFileSync(f, out);
    consumerEdits++;
  }
}

// 2. Rewrite moved files: self-imports, server packages, MastraDBMessage source.
for (const f of moved) {
  let src = readFileSync(f, 'utf8');
  src = src.replace(importRe, (all, pre, q, spec) => {
    if (serverMap.has(spec)) return `${pre}${q}${serverMap.get(spec)}${q}`;
    for (const [re, to] of selfMap) if (re.test(spec)) return `${pre}${q}${spec.replace(re, to)}${q}`;
    return all;
  });
  src = src.replace(
    /import type \{ MastraDBMessage \} from '@mastra\/core\/agent-controller';/,
    "import type { MastraDBMessage } from '@mastra/core/agent/message-list';",
  );
  writeFileSync(f, src);
}

// 3. git mv.
for (const f of moved) {
  const d = destOf(f);
  mkdirSync(dirname(d), { recursive: true });
  execSync(`git mv ${JSON.stringify(relative(repo, f))} ${JSON.stringify(relative(repo, d))}`);
}
console.log(`moved ${moved.size} files (${movedTests.length} tests), rewired ${consumerEdits} factory-ui files`);
