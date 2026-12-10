/**
 * The commands run as `mastracode <name> [args]`. Startup routes to a command only through
 * {@link findCommand}, and `mastracode --help` lists every entry, so a command added to
 * {@link COMMANDS} is both reachable and documented.
 */
import { ACP_OPTIONS, optionFlag } from './cli-options.js';
import { getCurrentVersion } from './version.js';

export interface CliCommand {
  /** The word that selects the command, as in `mastracode prune`. */
  readonly name: string;
  /** Other words that select it, such as `upgrade` for `update`. */
  readonly aliases?: readonly string[];
  /** The arguments after the word, as help shows them, such as `[--vacuum] [--keep-memory]`. */
  readonly args?: string;
  /** One line for `mastracode --help` and `mastracode <name> --help`. */
  readonly summary: string;
  /**
   * Options that may come before the word. ACP clients start sign-in as
   * `mastracode --acp login`, with the arguments they started the server with.
   */
  readonly leadingOptions?: readonly string[];
  /**
   * Whether `run` prints the command's own help for `--help` and `-h`. Otherwise
   * `mastracode <name> --help` prints the usage line and summary from this entry.
   */
  readonly handlesHelp?: boolean;
  /** Runs the command with the arguments after its word and resolves to the exit code. */
  readonly run: (args: string[]) => Promise<number>;
}

const plugin: CliCommand = {
  name: 'plugin',
  args: 'scaffold <dir> [--id <id>] [--name <name>]',
  summary: 'Create a plugin in <dir>',
  run: runPluginCommand,
};

export const COMMANDS: readonly CliCommand[] = [
  {
    name: 'login',
    args: '[--provider <id>]',
    summary: 'Sign in to a model provider or save an API key',
    leadingOptions: [optionFlag(ACP_OPTIONS.acp), optionFlag(ACP_OPTIONS.dangerousAutoApprove)],
    run: async args => {
      const { runLoginCommand } = await import('./login-command.js');
      return runLoginCommand({ args });
    },
  },
  {
    name: 'update',
    aliases: ['upgrade'],
    summary: 'Install the latest version',
    handlesHelp: true,
    run: async args => {
      const { runUpdateCommand } = await import('./update-command.js');
      return runUpdateCommand({ args, currentVersion: getCurrentVersion() });
    },
  },
  {
    name: 'prune',
    args: '[--vacuum] [--keep-memory]',
    summary: 'Prune old data from storage',
    handlesHelp: true,
    run: async args => {
      const { runPruneCommand } = await import('@mastra/code-sdk/utils/prune-cli');
      return runPruneCommand(args);
    },
  },
  plugin,
];

export interface FoundCommand {
  command: CliCommand;
  /** The arguments after the command's word. */
  args: string[];
}

/** The command `argv` runs, or undefined when it runs none (the TUI, a headless run or ACP). */
export function findCommand(argv: string[]): FoundCommand | undefined {
  for (const command of COMMANDS) {
    const leading = new Set(command.leadingOptions);
    const index = argv.findIndex((arg, i) => i >= 2 && !leading.has(arg));
    const word = index === -1 ? undefined : argv[index];
    if (word !== undefined && (word === command.name || command.aliases?.includes(word))) {
      return { command, args: argv.slice(index + 1) };
    }
  }
  return undefined;
}

export function isHelpArg(arg: string): boolean {
  return arg === '--help' || arg === '-h';
}

/** The command's line in help, such as `Install the latest version (alias: upgrade)`. */
export function describeCommand(command: CliCommand): string {
  const aliases = command.aliases?.length ? ` (alias: ${command.aliases.join(', ')})` : '';
  return `${command.summary}${aliases}`;
}

/** `Usage: mastracode <name> <args>`. */
export function formatCommandUsage(command: CliCommand): string {
  return `Usage: mastracode ${[command.name, command.args].filter(Boolean).join(' ')}`;
}

/**
 * Runs a command found by {@link findCommand}, or prints its help for `--help` and `-h`,
 * and resolves to the exit code once stdout and stderr have been flushed.
 */
export async function runCommand({ command, args }: FoundCommand): Promise<number> {
  let code: number;
  if (!command.handlesHelp && args.some(isHelpArg)) {
    process.stdout.write(`${formatCommandUsage(command)}\n\n${describeCommand(command)}.\n`);
    code = 0;
  } else {
    code = await command.run(args);
  }
  // process.exit() drops writes a pipe has not accepted yet.
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise(resolve => stream.write('', resolve))));
  return code;
}

async function runPluginCommand(args: string[]): Promise<number> {
  const [subcommand, dir] = args;
  if (subcommand !== 'scaffold' || !dir) {
    process.stderr.write(`${formatCommandUsage(plugin)}\n`);
    return 1;
  }

  const { formatScaffoldSuccess, scaffoldPlugin } = await import('@mastra/code-sdk/plugins/scaffold');
  const id = readFlag(args, '--id');
  const name = readFlag(args, '--name');
  const targetDir = scaffoldPlugin(dir, { ...(id ? { id } : {}), ...(name ? { name } : {}) });
  process.stdout.write(`${formatScaffoldSuccess(targetDir)}\n`);
  return 0;
}

function readFlag(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}
