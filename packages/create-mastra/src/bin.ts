#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import * as nodeModule from 'node:module';

// Enable Node's on-disk compile cache before loading the CLI graph. ESM static
// imports evaluate before this module's body, so the real entry is loaded
// dynamically. Node honors NODE_DISABLE_COMPILE_CACHE itself.
(nodeModule as { enableCompileCache?: () => unknown }).enableCompileCache?.();

// Node warns when getColorDepth() sees conflicting color env vars. The full CLI
// graph reaches that call; trigger the same warning before the version fast path.
const forceColor = process.env.FORCE_COLOR;
const hasColorConflict =
  forceColor !== undefined &&
  ['', '1', 'true', '2', '3'].includes(forceColor) &&
  ((process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') ||
    (process.env.NODE_DISABLE_COLORS !== undefined && process.env.NODE_DISABLE_COLORS !== ''));
if (hasColorConflict) {
  const { WriteStream } = await import('node:tty');
  WriteStream.prototype.getColorDepth.call({});
  // Let Node finish writing the warning before a fast route calls process.exit().
  await new Promise<void>(resolve => setImmediate(resolve));
}

// Version is a cheap probe; answer it without loading the bundled Mastra CLI.
if (process.argv.length === 3 && (process.argv[2] === '--version' || process.argv[2] === '-v')) {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  process.stdout.write(`${pkg.version}\n`);
} else {
  await import('./index.js');
}
