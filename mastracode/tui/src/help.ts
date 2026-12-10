import { formatHeadlessUsageSections } from '@mastra/code-sdk/headless/index';

/** True when argv asks for the top-level usage text (`--help` or `-h`). */
export function isHelpRequest(argv: string[]): boolean {
  return argv.slice(2).some(arg => arg === '--help' || arg === '-h');
}

/**
 * The `mastracode --help` text. It lists every way to start Mastra Code (the
 * interactive TUI, a resumed thread, a headless run and the ACP server) and the
 * subcommands, then the headless options, so no mode is missing from it.
 */
export function formatCliUsage(): string {
  return `
Usage:
  mastracode [options]                          Start the interactive TUI
  mastracode resume <thread-id>                 Resume a thread in the interactive TUI
  mastracode --prompt <text> [options]          Run one task headless (no TUI) and exit
  mastracode --acp [--dangerous-auto-approve]   Run as an Agent Client Protocol (ACP) server
  mastracode <command> [args]                   Run one of the commands below

Commands:
  login [--provider <id>]            Sign in to a model provider or save an API key
  update                             Install the latest version (alias: upgrade)
  prune [--vacuum] [--keep-memory]   Prune old data from the local database
  plugin scaffold <dir>              Create a plugin in <dir>

Interactive TUI options:
  --new                         Start a new thread instead of resuming the latest one
  --pack <id>                   Activate a mode pack (headless runs accept it too)
  --tui-prompt <text>           Send <text> as the first message, also when a thread is resumed
  --tui-initial-prompt <text>   Send <text> as the first message only when a new thread starts

ACP server options:
  --acp                         Serve ACP over stdin and stdout, for editors and other ACP clients
  --dangerous-auto-approve      With --acp, approve tool permission requests without asking the client

${formatHeadlessUsageSections()}`;
}
