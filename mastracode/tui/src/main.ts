#!/usr/bin/env node
/**
 * Main entry point for Mastra Code TUI.
 */
import * as nodeModule from 'node:module';

declare const MASTRACODE_VERSION: string | undefined;
const embeddedVersion = typeof MASTRACODE_VERSION !== 'undefined' ? MASTRACODE_VERSION : undefined;

// Enable Node's on-disk compile cache before loading any CLI code. ESM static
// imports evaluate before this module's body, so everything else is loaded
// dynamically. Node honors NODE_DISABLE_COMPILE_CACHE itself.
(nodeModule as { enableCompileCache?: () => unknown }).enableCompileCache?.();

async function main() {
  // Node warns when getColorDepth() sees conflicting color env vars. The full CLI
  // graph reaches that call; trigger the same warning before the fast paths.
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

  // Handle the cheap routes before importing the TUI/code-sdk graph.
  const { getCurrentVersion, isVersionCommand } = await import('./version.js');
  if (isVersionCommand(process.argv)) {
    process.stdout.write(`${embeddedVersion ?? getCurrentVersion()}\n`);
    return;
  }

  const { findCommand, runCommand } = await import('./commands.js');
  const command = findCommand(process.argv);
  if (command) {
    process.exit(await runCommand(command));
  }

  const { formatCliUsage, isHelpRequest } = await import('./help.js');
  if (isHelpRequest(process.argv)) {
    const { takeInitialPrompt, takePackFlag } = await import('./initial-prompt.js');
    const packFlag = takePackFlag(process.argv);
    if (packFlag.error) {
      process.stderr.write(`${packFlag.error}\n`);
      process.exitCode = 1;
      return;
    }
    const initialPrompt = takeInitialPrompt(packFlag.argv, process.env);
    if (initialPrompt.error) {
      process.stderr.write(`${initialPrompt.error}\n`);
      process.exitCode = 1;
      return;
    }
    // A prompt flag consumes the next argument even when it is `--help`.
    if (!initialPrompt.flag || isHelpRequest(initialPrompt.argv)) {
      process.stdout.write(formatCliUsage());
      return;
    }
  }

  const { runTui } = await import('./run-tui.js');
  await runTui();
}

main().catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Fatal error: ${message}`);
  if (error instanceof Error && error.stack) console.error(error.stack);
  process.exitCode = 1;
});
