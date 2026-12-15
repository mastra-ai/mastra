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
    process.stdout.write(formatCliUsage());
    return;
  }

  const { runTui } = await import('./run-tui.js');
  await runTui();
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
