import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateTypes } from '@internal/types-builder';
import { copy } from 'fs-extra';
import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: [
    'src/bin.ts',
    'src/index.ts',
    'src/analytics/index.ts',
    'src/commands/create/create.ts',
    'src/commands/experiment/runtime.ts',
    'src/internal/auth.ts',
  ],
  treeshake: true,
  format: ['esm'],
  fixedExtension: false,
  nodeProtocol: 'strip',
  dts: false,
  clean: true,
  onSuccess: async () => {
    const studioPath = dirname(fileURLToPath(import.meta.resolve('@internal/playground/package.json')));
    const factoryUIPath = dirname(fileURLToPath(import.meta.resolve('@internal/factory-ui/package.json')));
    await copy(join('src', 'public', 'starter-files'), join('dist', 'starter-files'));
    await copy(join('src', 'public', 'templates'), join('dist', 'templates'));
    await copy(join(studioPath, 'dist'), join('dist', 'studio'));
    await copy(join(factoryUIPath, 'dist'), join('dist', 'factory'));
    await generateTypes(process.cwd());
    // Snapshot top-level help so `mastra --help` can answer without loading the
    // command graph. Strip styling; the bin wrapper restyles the Mastra title.
    const help = spawnSync(process.execPath, ['dist/index.js', '--help'], {
      encoding: 'utf8',
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    });
    if (help.status !== 0) throw new Error(`Failed to render CLI help: ${help.stderr}`);
    writeFileSync('dist/help.txt', help.stdout.replace(/\x1b\[[0-9;]*m/g, ''));
  },
});
