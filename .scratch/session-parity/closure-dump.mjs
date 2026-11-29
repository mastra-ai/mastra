// Lists factory-ui modules reached from SessionView that sit outside the view tree.
import { readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, resolve, relative } from 'node:path';

const root = resolve('mastracode/factory-ui/src');
const entry = resolve(root, 'ui/domains/chat/components/SessionView.tsx');
const viewDirs = ['ui/domains/chat/', 'ui/domains/search/', 'ui/domains/workspace-viewer/'];
const allowed = new Set(process.argv.slice(2));
const providerRe =
  /^ui\/domains\/chat\/(Chat\.tsx|index\.ts|context\/(ChatSessionProvider|ChatSessionActionsProvider|ChatThinkingProvider|ChatModelsProvider|ChatTranscriptProvider|ChatConnectionProvider|ChatPermissionsProvider|RouterSessionHost|ChatSessionTestProvider)\.tsx|hooks\/useAgentController\w+\.ts)$/;

const exts = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'];
function resolveSpec(from, spec) {
  if (!spec.startsWith('.')) return undefined;
  const base = resolve(dirname(from), spec);
  for (const e of exts) {
    const p = base + e;
    if (existsSync(p) && statSync(p).isFile()) return p;
  }
}

const seen = new Set();
const outside = new Map();
const stack = [entry];
while (stack.length) {
  const file = stack.pop();
  if (seen.has(file)) continue;
  seen.add(file);
  const rel = relative(root, file);
  const inView = viewDirs.some(d => rel.startsWith(d)) && !providerRe.test(rel);
  if (!inView) continue;
  const src = readFileSync(file, 'utf8');
  for (const m of src.matchAll(/(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const target = resolveSpec(file, m[1] ?? m[2]);
    if (!target) continue;
    const trel = relative(root, target);
    if ((!viewDirs.some(d => trel.startsWith(d)) || providerRe.test(trel)) && !allowed.has(trel)) {
      if (!outside.has(trel)) outside.set(trel, new Set());
      outside.get(trel).add(rel);
      continue;
    }
    stack.push(target);
  }
}
if (process.env.DUMP) {
  for (const f of seen) {
    const r = relative(root, f);
    if (viewDirs.some(d => r.startsWith(d)) && !providerRe.test(r)) console.log(r);
  }
  process.exit(0);
}
for (const [mod, users] of [...outside].sort((a, b) => b[1].size - a[1].size)) {
  console.log(`${mod}  <- ${users.size}: ${[...users].map(u => u.split('/').pop()).join(', ')}`);
}
console.log(`\n${outside.size} outside modules, ${seen.size} files visited`);
