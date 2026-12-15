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
const isHelp = args.length === 1 && (args[0] === '--help' || args[0] === '-h' || args[0] === 'help');

if (isVersion) {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  process.stdout.write(`${pkg.version}\n`);
} else if (isHelp) {
  try {
    const help = readFileSync(new URL('./help.txt', import.meta.url), 'utf8');
    process.stdout.write(help.replace('\nMastra is a typescript', `\n${pc.bold(pc.cyan('Mastra'))} is a typescript`));
  } catch {
    await import('./index.js');
  }
} else {
  await import('./index.js');
}
