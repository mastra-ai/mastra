import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const runTui = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('./run-tui.js', () => ({ runTui }));

const originalArgv = process.argv;
const originalExitCode = process.exitCode;

beforeEach(() => {
  vi.resetModules();
  runTui.mockReset();
  runTui.mockResolvedValue(undefined);
});

afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
});

it('prints the version without loading the TUI', async () => {
  process.argv = ['node', 'mastracode', '--version'];
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

  await import('./main.js');

  await vi.waitFor(() => expect(stdout).toHaveBeenCalledTimes(1));
  expect(stdout.mock.calls[0]?.[0]).toMatch(/^\d+\.\d+\.\d+/);
  expect(runTui).not.toHaveBeenCalled();
});

it('prints top-level help without loading the TUI', async () => {
  process.argv = ['node', 'mastracode', '--help'];
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

  await import('./main.js');

  await vi.waitFor(() => expect(stdout).toHaveBeenCalledTimes(1));
  expect(stdout.mock.calls[0]?.[0]).toContain('Usage:');
  expect(stdout.mock.calls[0]?.[0]).toContain('plugin scaffold');
  expect(runTui).not.toHaveBeenCalled();
});

it('routes command help without loading the TUI', async () => {
  process.argv = ['node', 'mastracode', 'plugin', '--help'];
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(((
    _chunk: string | Uint8Array,
    ...args: unknown[]
  ) => {
    const callback = args.find(arg => typeof arg === 'function') as (() => void) | undefined;
    callback?.();
    return true;
  }) as typeof process.stdout.write);
  let exitCode: number | undefined;
  const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCode = code;
    throw new Error('process.exit');
  }) as typeof process.exit);
  vi.spyOn(console, 'error').mockImplementation(() => {});

  await import('./main.js');

  await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  expect(exitCode).toBe(0);
  expect(stdout.mock.calls.some(([chunk]) => String(chunk).includes('Usage: mastracode plugin'))).toBe(true);
  expect(runTui).not.toHaveBeenCalled();
});

it('reports startup failures with Mastra Code’s fatal error format', async () => {
  process.argv = ['node', 'mastracode'];
  runTui.mockRejectedValueOnce(new Error('boom'));
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});

  await import('./main.js');

  await vi.waitFor(() => expect(stderr).toHaveBeenCalledWith('Fatal error: boom'));
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('Error: boom'));
  expect(process.exitCode).toBe(1);
});

it('rejects an incomplete --pack before printing help', async () => {
  process.argv = ['node', 'mastracode', '--pack', '--help'];
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

  await import('./main.js');

  await vi.waitFor(() => expect(stderr).toHaveBeenCalledWith('--pack needs a value\n'));
  expect(stdout).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
  expect(runTui).not.toHaveBeenCalled();
});

it('does not treat --help consumed as a prompt value as a help request', async () => {
  process.argv = ['node', 'mastracode', '--tui-prompt', '--help'];
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

  await import('./main.js');

  await vi.waitFor(() => expect(runTui).toHaveBeenCalledTimes(1));
  expect(stdout).not.toHaveBeenCalled();
});
