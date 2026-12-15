#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import pc from 'picocolors';

// Enable Node's on-disk compile cache before loading the CLI graph. ESM static
// imports evaluate before this module's body, so the real entry is loaded
// dynamically. Node honors NODE_DISABLE_COMPILE_CACHE itself.
(nodeModule as { enableCompileCache?: () => unknown }).enableCompileCache?.();

const args = process.argv.slice(2);
const isVersion = args.length === 1 && (args[0] === '--version' || args[0] === '-v');
const isHelp = args.length === 1 && (args[0] === '--help' || args[0] === '-h');
// Node emits a color-conflict warning from getColorDepth(), which the full CLI
// graph reaches but the fast paths do not. Trigger the same warning before them.
const forceColor = process.env.FORCE_COLOR;
const hasColorConflict =
  forceColor !== undefined &&
  ['', '1', 'true', '2', '3'].includes(forceColor) &&
  ((process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') ||
    (process.env.NODE_DISABLE_COLORS !== undefined && process.env.NODE_DISABLE_COLORS !== ''));
// Node emits a color-conflict warning from getColorDepth(), which the full CLI
// graph reaches but the fast paths do not. Trigger the same warning before them.
if (hasColorConflict) {
  const { WriteStream } = await import('node:tty');
  WriteStream.prototype.getColorDepth.call({});
  // Let Node finish writing the warning before a fast route calls process.exit().
  await new Promise<void>(resolve => setImmediate(resolve));
}
// Commander wraps help to the terminal width; the snapshot is rendered for the
// non-TTY default width of 80, so only reuse it where that width applies.
const canUseHelpSnapshot = !process.stdout.isTTY || process.stdout.columns === 80;

function commanderUsesColor(): boolean {
  const { NO_COLOR, FORCE_COLOR, CLICOLOR_FORCE } = process.env;
  if (NO_COLOR || FORCE_COLOR === '0' || FORCE_COLOR === 'false') return false;
  if (FORCE_COLOR || CLICOLOR_FORCE !== undefined) return true;
  return Boolean(process.stdout.isTTY && process.stdout.hasColors?.());
}

if (isVersion) {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  process.stdout.write(`${pkg.version}\n`);
} else if (isHelp && canUseHelpSnapshot) {
  let help: string | undefined;
  try {
    help = readFileSync(new URL('./help.txt', import.meta.url), 'utf8');
  } catch {
    // Fall back to the full CLI if the build snapshot is unavailable.
  }
  if (help === undefined) {
    await import('./index.js');
  } else {
    const title = commanderUsesColor() && pc.isColorSupported ? pc.bold(pc.cyan('Mastra')) : 'Mastra';
    process.stdout.write(help.replace('\nMastra is a typescript', `\n${title} is a typescript`));
  }
} else {
  await import('./index.js');
}
