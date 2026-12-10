import { describe, expect, it } from 'vitest';
import { findCommand } from './commands.js';

const run = (...args: string[]) => {
  const found = findCommand(['node', 'mastracode', ...args]);
  return found && { name: found.command.name, args: found.args };
};

describe('findCommand', () => {
  it.each(['update', 'upgrade'])('treats `mastracode %s` as the update command', word => {
    expect(run(word)).toEqual({ name: 'update', args: [] });
    expect(run(word, '--help')).toEqual({ name: 'update', args: ['--help'] });
  });

  it('runs login after the options an ACP client started the server with', () => {
    // ACP terminal sign-in re-runs the server's own command line with `login` appended.
    expect(run('--acp', 'login', '--provider', 'anthropic')).toEqual({
      name: 'login',
      args: ['--provider', 'anthropic'],
    });
    expect(run('--dangerous-auto-approve', '--acp', 'login')).toEqual({ name: 'login', args: [] });
  });

  it('leaves prompts and the other modes alone', () => {
    expect(run()).toBeUndefined();
    expect(run('update the readme')).toBeUndefined();
    expect(run('--prompt', 'update')).toBeUndefined();
    expect(run('--prompt', 'login')).toBeUndefined();
    expect(run('--acp')).toBeUndefined();
    expect(run('--acp', 'prune')).toBeUndefined();
    expect(run('resume', 'thread-123')).toBeUndefined();
  });
});
