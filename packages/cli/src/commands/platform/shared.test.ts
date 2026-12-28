import * as p from '@clack/prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { confirmDelete } from './shared.js';

vi.mock('@clack/prompts', async importOriginal => ({
  ...(await importOriginal<typeof import('@clack/prompts')>()),
  confirm: vi.fn(async () => true),
}));

const original = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };

function terminal(stdin: boolean, stdout: boolean) {
  Object.defineProperty(process.stdin, 'isTTY', { value: stdin, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: stdout, configurable: true });
}

describe('confirmDelete', () => {
  beforeEach(() => vi.stubEnv('CI', ''));
  afterEach(() => {
    Object.defineProperty(process.stdin, 'isTTY', { value: original.stdin, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: original.stdout, configurable: true });
    vi.unstubAllEnvs();
    vi.mocked(p.confirm).mockClear();
  });

  it('asks at a terminal and deletes when confirmed', async () => {
    terminal(true, true);
    await expect(confirmDelete({}, 'Memory instance m1')).resolves.toBe(true);
    expect(p.confirm).toHaveBeenCalledOnce();
  });

  it.each([
    ['stdout is redirected', () => terminal(true, false), {}],
    ['stdin is not a terminal', () => terminal(false, true), {}],
    ['running in CI', () => (terminal(true, true), vi.stubEnv('CI', '1')), {}],
    ['printing JSON', () => terminal(true, true), { json: true }],
  ])('refuses without --yes, and never prompts, when %s', async (_, setup, opts) => {
    setup();
    await expect(confirmDelete(opts, 'Memory instance m1')).rejects.toThrow('Pass --yes to delete Memory instance m1.');
    expect(p.confirm).not.toHaveBeenCalled();
  });

  it('deletes with --yes without asking', async () => {
    terminal(true, false);
    await expect(confirmDelete({ yes: true, json: true }, 'Memory instance m1')).resolves.toBe(true);
    expect(p.confirm).not.toHaveBeenCalled();
  });
});
