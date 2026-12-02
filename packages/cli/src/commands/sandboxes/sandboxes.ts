import { Option } from 'commander';
import type { Command } from 'commander';
import pc from 'picocolors';
import { collect } from '../api/index.js';
import {
  environmentId,
  options,
  platformCommand,
  print,
  projectClient,
  table,
  wholeNumber,
} from '../platform/shared.js';
import { wrapAction } from '../utils.js';

export function registerSandboxesCommand(program: Command) {
  const sandboxes = platformCommand(program, 'sandboxes', 'Start and use sandboxes on Mastra Platform');

  sandboxes
    .command('list')
    .description('List sandboxes in an environment')
    .option('--env <environment>', 'Environment (defaults to production)')
    .option('--all', 'Include destroyed sandboxes')
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options<{ env?: string; all?: boolean }>(command);
        const platform = await projectClient(opts);
        const all = await platform.sandboxes.list(await environmentId(platform, opts.env));
        const list = opts.all ? all : all.filter(sandbox => sandbox.status !== 'destroyed');
        print(opts, list, () => table(list, ['id', 'status', 'provider', 'createdAt']));
      }),
    );

  sandboxes
    .command('create')
    .description('Start a sandbox')
    .option('--env <environment>', 'Environment (defaults to production)')
    .option('--idle-timeout <minutes>', 'Minutes of inactivity before the sandbox stops', wholeNumber)
    .option('--public-ports', 'Let anyone with a port URL reach it without signing in')
    .addOption(
      new Option('--network-isolation <mode>', 'Network isolation for the sandbox').choices(['ISOLATED', 'PRIVATE']),
    )
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options<{
          env?: string;
          idleTimeout?: number;
          publicPorts?: boolean;
          networkIsolation?: 'ISOLATED' | 'PRIVATE';
        }>(command);
        const platform = await projectClient(opts);
        const sandbox = await platform.createSandbox({
          environmentId: await environmentId(platform, opts.env),
          ...(opts.idleTimeout ? { idleTimeoutMinutes: opts.idleTimeout } : {}),
          ...(opts.publicPorts ? { publicPorts: true } : {}),
          ...(opts.networkIsolation ? { networkIsolation: opts.networkIsolation } : {}),
        });
        print(opts, { id: sandbox.sandboxId, status: sandbox.status }, () =>
          [
            `${pc.green('Started sandbox')} ${sandbox.sandboxId}`,
            '',
            `  Run a command in it: mastra sandboxes exec ${sandbox.sandboxId} -- ls -la`,
          ].join('\n'),
        );
      }),
    );

  sandboxes
    .command('exec <sandboxId> <command...>')
    .description('Run a command in a sandbox through the Platform and print its output. Put the command after --')
    .option('--cwd <path>', 'Directory to run the command in')
    .option('--var <KEY=VALUE>', 'Environment variable for the command (repeatable)', collect, [])
    .option('--timeout <seconds>', 'Stop the command after this many seconds (default: no limit)', wholeNumber)
    .action(
      wrapAction(async (sandboxId: string, argv: string[], _opts, command: Command) => {
        const opts = options<{ cwd?: string; var: string[]; timeout?: number }>(command);
        const env = Object.fromEntries(
          opts.var.map((pair, index) => {
            const at = pair.indexOf('=');
            // Named by position: a malformed value may be a secret, so it isn't echoed into logs.
            if (at < 1) throw new Error(`--var ${index + 1} expects KEY=VALUE`);
            return [pair.slice(0, at), pair.slice(at + 1)];
          }),
        );
        const [executable, ...args] = argv;
        // Arguments after the first are quoted, so `-- sh -c 'echo $HOME'` runs what was typed.
        const shellCommand = [executable!, ...args.map(shellQuote)].join(' ');
        const platform = await projectClient(opts);
        const result = await platform.sandboxes.exec(sandboxId, shellCommand, {
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          ...(opts.var.length ? { env } : {}),
          ...(opts.timeout ? { timeoutSeconds: opts.timeout } : {}),
        });
        if (opts.json) {
          print(
            opts,
            {
              exitCode: result.exitCode,
              stdout: result.stdout,
              stderr: result.stderr,
              timedOut: result.timedOut,
              truncated: result.truncated,
            },
            () => '',
          );
        } else {
          process.stdout.write(result.stdout);
          process.stderr.write(result.stderr);
          if (result.truncated) {
            process.stderr.write('\nmastra: the output was too long and was cut short; it is incomplete.\n');
          }
        }
        // Writes to a pipe are asynchronous on macOS; let them drain before exiting with the command's code.
        await Promise.all([process.stdout, process.stderr].map(s => new Promise(resolve => s.write('', resolve))));
        // A command stopped at its timeout has no exit code; 124 is what `timeout(1)` exits with.
        process.exit(result.timedOut ? 124 : (result.exitCode ?? 1));
      }),
    );

  sandboxes
    .command('destroy <sandboxId>')
    .description('Stop a sandbox and release it')
    .action(
      wrapAction(async (sandboxId: string, _opts, command: Command) => {
        const opts = options(command);
        const sandbox = await (await projectClient(opts)).getSandbox(sandboxId);
        await sandbox.destroy();
        print(opts, { id: sandboxId, destroyed: true }, () => `${pc.green('Destroyed sandbox')} ${sandboxId}`);
      }),
    );

  return sandboxes;
}

function shellQuote(arg: string) {
  return /^[\w./=:@-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}
