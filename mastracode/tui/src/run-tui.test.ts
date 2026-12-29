import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RequestContext } from '@mastra/core/request-context';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createMastraCode = vi.hoisted(() => vi.fn());
const preferences = vi.hoisted(() => ({ theme: 'dark', promptSuggestions: false }));

vi.mock('@mastra/code-sdk', async importOriginal => ({
  ...(await importOriginal<typeof import('@mastra/code-sdk')>()),
  createMastraCode,
}));
vi.mock('@mastra/code-sdk/onboarding/settings', async importOriginal => ({
  ...(await importOriginal<typeof import('@mastra/code-sdk/onboarding/settings')>()),
  loadSettings: () => ({ preferences, browser: undefined, factory: undefined }),
}));
vi.mock('@mastra/code-sdk/analytics', () => ({ createMastraCodeAnalytics: () => undefined }));
vi.mock('@mastra/code-sdk/utils/debug-log', () => ({ setupDebugLogging: () => {}, truncateLogFile: () => {} }));
vi.mock('./tui/commands/theme.js', () => ({
  applyThemePreference: async () => {},
  normalizeThemePreference: () => '',
}));

const { runTui } = await import('./run-tui.js');
const { ACP_OPTIONS, TUI_OPTIONS } = await import('./cli-options.js');
const { COMMANDS, describeCommand } = await import('./commands.js');

const originalArgv = process.argv;
const originalIsTTY = process.stdin.isTTY;

/** Run the boot until it reaches createMastraCode, and return the config it passed. */
async function bootConfig(options?: Parameters<typeof runTui>[0]) {
  createMastraCode.mockReset();
  // Never resolves: the test only needs the config, not a running TUI.
  createMastraCode.mockReturnValue(new Promise(() => {}));
  void runTui(options);
  await vi.waitFor(() => expect(createMastraCode).toHaveBeenCalledTimes(1));
  return createMastraCode.mock.calls[0]![0] as Record<string, unknown>;
}

/** Collects what reaches stdout, from process.stdout.write and from console.log. */
function captureStdout() {
  const chunks: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
    chunks.push(String(chunk));
    const callback = rest.find(arg => typeof arg === 'function') as (() => void) | undefined;
    callback?.();
    return true;
  }) as typeof process.stdout.write);
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    chunks.push(`${args.join(' ')}\n`);
  });
  return {
    text: () => chunks.join(''),
    clear: () => {
      chunks.length = 0;
    },
    restore: () => {
      write.mockRestore();
      log.mockRestore();
    },
  };
}

describe('runTui', () => {
  beforeEach(() => {
    process.argv = ['node', 'mastracode'];
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    for (const name of [
      'MASTRACODE_MODEL_ID',
      'MASTRACODE_YOLO',
      'MASTRACODE_DISABLE_MEMORY',
      'MASTRACODE_LOCAL',
      'MASTRA_THEME',
    ]) {
      vi.stubEnv(name, '');
    }
  });

  afterEach(() => {
    process.argv = originalArgv;
    Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
    vi.unstubAllEnvs();
    preferences.promptSuggestions = false;
  });

  it('passes a launcher’s knowledge and scopes through to createMastraCode', async () => {
    const knowledge = { key: 'director', instance: { id: 'director-knowledge' } as never };

    const config = await bootConfig({ createMastraCode: { knowledge, scopes: ['org:mastra', 'team:mastracode'] } });

    expect(config.knowledge).toBe(knowledge);
    expect(config.scopes).toEqual(['org:mastra', 'team:mastracode']);
    expect(config).toMatchObject({ createInitialThread: false, coAuthor: { name: 'mastracode' } });
  });

  it('lets a launcher option replace the value Mastra Code passes for the same key', async () => {
    const config = await bootConfig({ createMastraCode: { createInitialThread: true } });

    expect(config.createInitialThread).toBe(true);
  });

  it('passes only Mastra Code’s own options when called without options', async () => {
    const config = await bootConfig();

    expect(Object.keys(config).sort()).toEqual(
      [
        'coAuthor',
        'createInitialThread',
        'disableHooks',
        'disableMcp',
        'promptSuggestions',
        'subagents',
        'trustWorkspace',
        'unixSocketPubSub',
      ].sort(),
    );
    expect(config.trustWorkspace).toBeTypeOf('function');
  });

  it('follows a prompt suggestions change in /settings on the next run', async () => {
    const { promptSuggestions } = await bootConfig();
    if (typeof promptSuggestions !== 'function') throw new Error('Expected a decision per run');
    const requestContext = new RequestContext();

    expect(promptSuggestions({ requestContext })).toBe(false);
    preferences.promptSuggestions = true;
    expect(promptSuggestions({ requestContext })).toBe(true);
  });

  it('starts the session without the latest thread for --new', async () => {
    process.argv = ['node', 'mastracode', '--new'];

    const config = await bootConfig();

    expect(config.resumeLatestThread).toBe(false);
  });

  it('keeps --new last over a launcher’s thread options', async () => {
    process.argv = ['node', 'mastracode', '--new'];

    const config = await bootConfig({ createMastraCode: { createInitialThread: true, resumeLatestThread: true } });

    expect(config).toMatchObject({ createInitialThread: false, resumeLatestThread: false });
  });

  it('lists every startup mode, command and option in --help', async () => {
    const stdout = captureStdout();
    try {
      // `resume --help` used to resume a thread named "--help".
      for (const argv of [['--help'], ['-h'], ['--acp', '--help'], ['resume', '--help']]) {
        createMastraCode.mockReset();
        process.argv = ['node', 'mastracode', ...argv];

        await runTui();

        const text = stdout.text();
        const lines = text.split('\n');
        // A long label sits alone on its line, with its help alone on the next one.
        const helpLine = (label: string, help: string) => {
          const index = lines.findIndex(line => line.startsWith(`  ${label}`));
          if (index === -1) return undefined;
          if (lines[index].endsWith(help)) return lines[index];
          return lines[index + 1]?.trim() === help ? lines[index + 1] : undefined;
        };
        const listed = (label: string, help: string) => helpLine(label, help) !== undefined;
        expect(text).toContain('mastracode --acp [--dangerous-auto-approve]');
        expect(text).toContain('mastracode resume <thread-id>');
        expect(text).toContain('mastracode --prompt <text> [options]');
        for (const command of COMMANDS) {
          expect(listed(command.name, describeCommand(command)), command.name).toBe(true);
        }
        const options = [...Object.values(TUI_OPTIONS), ...Object.values(ACP_OPTIONS)];
        for (const option of options) {
          expect(listed(`--${option.key}`, option.help), option.key).toBe(true);
        }
        // The interactive and ACP options share one help column.
        const helpColumns = options.map(option => lines.find(line => line.endsWith(option.help))!.indexOf(option.help));
        expect(new Set(helpColumns).size, `help columns ${helpColumns.join(', ')}`).toBe(1);
        // A long command goes on its own line instead of pushing every command's summary to the right.
        const commandColumns = COMMANDS.map(command => {
          const summary = describeCommand(command);
          return helpLine(command.name, summary)!.indexOf(summary);
        });
        expect(new Set(commandColumns).size, `command columns ${commandColumns.join(', ')}`).toBe(1);
        expect(commandColumns[0]).toBeLessThanOrEqual(45);
        expect(text).toContain('Headless (non-interactive) mode options:');
        expect(text).toMatch(/^ {2}--output, -o /m);
        expect(createMastraCode).not.toHaveBeenCalled();
        expect(process.exitCode).toBeUndefined();
        stdout.clear();
      }
    } finally {
      stdout.restore();
    }
  });

  it('explains each command with `mastracode <command> --help` instead of running it', async () => {
    const stdout = captureStdout();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    // Commands work in the current directory, so asking for help must leave it untouched.
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'mastracode-help-'));
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(project);
    const plugin = COMMANDS.find(command => command.name === 'plugin')!;
    const cases = [
      ...COMMANDS.flatMap(command =>
        [command.name, ...(command.aliases ?? [])].map(word => ({ command, argv: [word] })),
      ),
      // Used to scaffold and register a plugin named "-help" in the project.
      { command: plugin, argv: ['plugin', 'scaffold'] },
    ];
    try {
      for (const { command, argv } of cases) {
        createMastraCode.mockReset();
        process.argv = ['node', 'mastracode', ...argv, '--help'];

        await runTui();

        // The usage line `mastracode --help` lists, also where the command prints its own help.
        expect(stdout.text(), argv.join(' ')).toContain(
          `mastracode ${[command.name, command.args].filter(Boolean).join(' ')}`,
        );
        expect(exit).toHaveBeenLastCalledWith(0);
        expect(createMastraCode).not.toHaveBeenCalled();
        stdout.clear();
      }
      expect(fs.readdirSync(project)).toEqual([]);
    } finally {
      cwd.mockRestore();
      fs.rmSync(project, { recursive: true, force: true });
      exit.mockRestore();
      stdout.restore();
    }
  });

  it('scaffolds a plugin with `mastracode plugin scaffold <dir>`, and prints usage without <dir>', async () => {
    const stdout = captureStdout();
    const stderrChunks: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      stderrChunks.push(String(chunk));
      (rest.find(arg => typeof arg === 'function') as (() => void) | undefined)?.();
      return true;
    }) as typeof process.stderr.write);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'mastracode-plugin-'));
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(project);
    try {
      createMastraCode.mockReset();
      process.argv = ['node', 'mastracode', 'plugin', 'scaffold'];
      await runTui();
      expect(exit).toHaveBeenLastCalledWith(1);
      expect(stderrChunks.join('')).toBe('Usage: mastracode plugin scaffold <dir> [--id <id>] [--name <name>]\n');
      expect(fs.readdirSync(project)).toEqual([]);

      process.argv = [
        'node',
        'mastracode',
        'plugin',
        'scaffold',
        './foo-tools',
        '--id',
        'acme.foo',
        '--name',
        'Foo Tools',
      ];
      await runTui();
      expect(exit).toHaveBeenLastCalledWith(0);
      const pluginDir = path.join(project, 'foo-tools');
      expect(stdout.text()).toContain(`Created Mastra Code plugin scaffold at ${pluginDir}`);
      const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, '.mastracode-plugin.json'), 'utf8'));
      expect(manifest.plugins).toEqual([expect.objectContaining({ id: 'acme.foo', name: 'Foo Tools' })]);
      expect(createMastraCode).not.toHaveBeenCalled();
    } finally {
      cwd.mockRestore();
      fs.rmSync(project, { recursive: true, force: true });
      exit.mockRestore();
      stderr.mockRestore();
      stdout.restore();
    }
  });

  it('rejects --new where it would be ignored', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      createMastraCode.mockReset();
      process.argv = ['node', 'mastracode', 'resume', 'thread-123', '--new'];
      await runTui();
      expect(process.exitCode).toBe(1);
      expect(stderr).toHaveBeenCalledWith('mastracode resume cannot be combined with --new.\n');
      process.exitCode = undefined;

      process.argv = ['node', 'mastracode', '--new', '--continue', '--prompt', 'hello'];
      await runTui();
      expect(process.exitCode).toBe(1);
      expect(stderr).toHaveBeenCalledWith(
        '--new starts the interactive TUI; headless runs already start a new thread unless --continue or --thread is passed\n',
      );
      process.exitCode = undefined;

      process.argv = ['node', 'mastracode', '--continue', '--prompt', '--pack=foo', '--new'];
      await runTui();
      expect(process.exitCode).toBe(1);
      expect(createMastraCode).not.toHaveBeenCalled();
    } finally {
      process.exitCode = undefined;
      stderr.mockRestore();
    }
  });

  it('does not carry a previous launcher’s options into a call without options', async () => {
    await bootConfig({ createMastraCode: { scopes: ['org:mastra'] } });

    const config = await bootConfig();

    expect(config).not.toHaveProperty('scopes');
  });
});
