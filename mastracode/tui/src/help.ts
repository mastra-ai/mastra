import { formatHeadlessUsageSections } from '@mastra/code-sdk/headless/index';
import { ACP_OPTIONS, optionFlag, TUI_OPTIONS } from './cli-options.js';
import type { CliOption } from './cli-options.js';
import { COMMANDS, describeCommand, isHelpArg } from './commands.js';
import { RESUME_USAGE } from './resume-command.js';

/** True when argv asks for the top-level usage text (`--help` or `-h`). */
export function isHelpRequest(argv: string[]): boolean {
  return argv.slice(2).some(isHelpArg);
}

interface Row {
  label: string;
  help: string;
}

/** Rows as an indented two-column block, the help column aligned three spaces after the widest label. */
function renderRows(rows: readonly Row[]): string {
  const width = Math.max(...rows.map(row => row.label.length)) + 3;
  return rows.map(({ label, help }) => `  ${label.padEnd(width)}${help}`).join('\n');
}

function optionRows(options: Record<string, CliOption>): Row[] {
  return Object.values(options).map(option => ({
    label: option.placeholder ? `${optionFlag(option)} ${option.placeholder}` : optionFlag(option),
    help: option.help,
  }));
}

/**
 * The `mastracode --help` text: every way to start Mastra Code, the commands from
 * `COMMANDS`, the options from `TUI_OPTIONS` and `ACP_OPTIONS`, then the headless options.
 */
export function formatCliUsage(): string {
  const acp = `${optionFlag(ACP_OPTIONS.acp)} [${optionFlag(ACP_OPTIONS.dangerousAutoApprove)}]`;
  const usage = renderRows([
    { label: 'mastracode [options]', help: 'Start the interactive TUI' },
    { label: `mastracode ${RESUME_USAGE}`, help: 'Resume a thread in the interactive TUI' },
    { label: 'mastracode --prompt <text> [options]', help: 'Run one task headless (no TUI) and exit' },
    { label: `mastracode ${acp}`, help: 'Run as an Agent Client Protocol (ACP) server' },
    { label: 'mastracode <command> [args]', help: 'Run one of the commands below' },
  ]);
  const commands = renderRows(
    COMMANDS.map(command => ({
      label: [command.name, command.args].filter(Boolean).join(' '),
      help: describeCommand(command),
    })),
  );

  return `
Usage:
${usage}

Commands:
${commands}

  Run mastracode <command> --help for a command's usage.

Interactive TUI options:
${renderRows(optionRows(TUI_OPTIONS))}

ACP server options:
${renderRows(optionRows(ACP_OPTIONS))}

${formatHeadlessUsageSections()}`;
}
