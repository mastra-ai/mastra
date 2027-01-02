import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRunCommandTool, extractBaseCommand, findWindowsShellRewrite, isPathAllowed } from './run-command-tool';

const run = (tool: ReturnType<typeof createRunCommandTool>, input: { command: string; cwd?: string }) =>
  tool.execute!({ timeout: 10000, ...input } as any, {} as any) as Promise<any>;

describe('isPathAllowed', () => {
  it('handles POSIX paths', () => {
    const p = path.posix;
    expect(isPathAllowed('/base', ['/base'], p)).toBe(true);
    expect(isPathAllowed('/base/sub/dir', ['/base'], p)).toBe(true);
    expect(isPathAllowed('/base2', ['/base'], p)).toBe(false);
    expect(isPathAllowed('/base/../etc', ['/base'], p)).toBe(false);
    expect(isPathAllowed('/base/..cache', ['/base'], p)).toBe(true);
    expect(isPathAllowed('/anything', [], p)).toBe(true);
  });

  it('handles Windows paths', () => {
    const p = path.win32;
    expect(isPathAllowed('C:\\base', ['C:\\base'], p)).toBe(true);
    expect(isPathAllowed('C:\\base\\sub', ['C:\\base'], p)).toBe(true);
    expect(isPathAllowed('c:\\BASE\\sub', ['C:\\base'], p)).toBe(true);
    expect(isPathAllowed('C:/base/sub', ['C:\\base'], p)).toBe(true);
    expect(isPathAllowed('C:\\base2', ['C:\\base'], p)).toBe(false);
    expect(isPathAllowed('C:\\base\\..\\x', ['C:\\base'], p)).toBe(false);
    expect(isPathAllowed('D:\\base\\sub', ['C:\\base'], p)).toBe(false);
  });
});

describe('extractBaseCommand', () => {
  it.each([
    ['git status', 'git'],
    ['/usr/bin/git status', 'git'],
    ['"rm" x', 'rm'],
    ["'rm' x", 'rm'],
    ['r"m" x', 'rm'],
    ['"r"m x', 'rm'],
    ['./echo. x', 'echo.'],
    ['git.exe status', 'git.exe'],
  ])('POSIX: %s -> %s', (input, expected) => {
    expect(extractBaseCommand(input, 'linux')).toBe(expected);
  });

  it.each([
    ['C:\\tools\\git.exe status', 'git'],
    ['.\\bin\\node -v', 'node'],
    ['RM.EXE -rf x', 'rm'],
    ['script.cmd', 'script'],
    ['"rm.exe" -rf x', 'rm'],
    ['"C:/Program Files/rm.exe" x', 'rm'],
    ['rm. -rf x', 'rm'],
    ['rm.exe. -rf x', 'rm'],
    ['r"m" x', 'rm'],
  ])('Windows: %s -> %s', (input, expected) => {
    expect(extractBaseCommand(input, 'win32')).toBe(expected);
  });
});

describe('findWindowsShellRewrite', () => {
  it.each(['%COMSPEC% /c x', 'r^m x', '!X! y', '"rm" x', "'rm' x"])('flags %s on win32', command => {
    expect(findWindowsShellRewrite(command, 'win32')).toBeDefined();
  });

  it.each(['echo hello', 'git status', 'echo "a b"', "node -e 'x'"])('allows %s on win32', command => {
    expect(findWindowsShellRewrite(command, 'win32')).toBeUndefined();
  });

  it('never flags on POSIX', () => {
    expect(findWindowsShellRewrite('%COMSPEC% /c x', 'linux')).toBeUndefined();
  });
});

describe('createRunCommandTool', () => {
  describe('on win32', () => {
    const originalPlatform = process.platform;
    beforeEach(() => Object.defineProperty(process, 'platform', { value: 'win32' }));
    afterEach(() => Object.defineProperty(process, 'platform', { value: originalPlatform }));

    it.each(['tool.exe x', 'tool x', 'TOOL.EXE. x'])(
      'blocks %s when additionalBlockedCommands has an extension',
      async command => {
        const tool = createRunCommandTool({ additionalBlockedCommands: ['tool.exe'] });
        const res = await run(tool, { command });
        expect(res.success).toBe(false);
        expect(res.message).toContain("'tool' is not permitted");
      },
    );

    it('matches allowedCommands entries that have an extension', async () => {
      const tool = createRunCommandTool({ allowedCommands: ['node.exe'], allowedBasePaths: ['C:\\nowhere'] });
      const res = await run(tool, { command: 'node.exe -v', cwd: 'C:\\elsewhere' });
      // Passing the allowlist means the next check (cwd) is what rejects it.
      expect(res.message).toContain('is not within allowed paths');
    });

    it.each(['safe.exe x', 'safe x'])('does not let a safe.cmd allowlist entry permit %s', async command => {
      const tool = createRunCommandTool({ allowedCommands: ['safe.cmd'] });
      const res = await run(tool, { command });
      expect(res.message).toContain('is not in the allowed commands list');
    });

    it.each(['SAFE.CMD x', 'safe.cmd. x'])('lets a safe.cmd allowlist entry permit %s', async command => {
      const tool = createRunCommandTool({ allowedCommands: ['safe.cmd'], allowedBasePaths: ['C:\\nowhere'] });
      const res = await run(tool, { command, cwd: 'C:\\elsewhere' });
      expect(res.message).toContain('is not within allowed paths');
    });

    it.each(['%COMSPEC% /c echo launcher-ran', 'r^m x', '!COMSPEC! /c echo x', 'echo 100%', '"r"m x', "'echo' x"])(
      'rejects %s before cmd.exe can rewrite the command word',
      async command => {
        const res = await run(createRunCommandTool(), { command });
        expect(res.success).toBe(false);
        expect(res.message).toMatch(/cmd\.exe expansion|quotes in the command name/);
      },
    );

    it('still lets ordinary commands with quoted arguments through', async () => {
      const tool = createRunCommandTool({ allowedCommands: ['echo'], allowedBasePaths: ['C:\\nowhere'] });
      const res = await run(tool, { command: 'echo "hello world"', cwd: 'C:\\elsewhere' });
      // Passing the Windows checks and the allowlist means the cwd check is what rejects it.
      expect(res.message).toContain('is not within allowed paths');
    });

    it('leaves %, ! and ^ to the caller when allowUnsafeCharacters is set', async () => {
      const tool = createRunCommandTool({
        allowUnsafeCharacters: true,
        allowedCommands: ['echo'],
        allowedBasePaths: ['C:\\nowhere'],
      });
      const res = await run(tool, { command: 'echo 100%', cwd: 'C:\\elsewhere' });
      expect(res.message).toContain('is not within allowed paths');
    });

    it('lets an extensionless allowlist entry permit any extension', async () => {
      const tool = createRunCommandTool({ allowedCommands: ['node'], allowedBasePaths: ['C:\\nowhere'] });
      const res = await run(tool, { command: 'node.exe -v', cwd: 'C:\\elsewhere' });
      expect(res.message).toContain('is not within allowed paths');
    });
  });

  it.runIf(process.platform === 'win32')('blocks Windows-path invocations of blocked commands', async () => {
    const tool = createRunCommandTool({ allowUnsafeCharacters: true });
    const res = await run(tool, { command: 'C:\\Windows\\rm.exe x' });
    expect(res.success).toBe(false);
    expect(res.message).toContain("'rm' is not permitted");
  });

  describe.runIf(process.platform === 'win32')('native cmd.exe execution', () => {
    it.each(['%COMSPEC% /c echo launcher-ran', 'e^cho hello', '!COMSPEC! /c echo x', '"e"cho hello', "'echo' hello"])(
      'rejects disallowed shell rewrite %s before execution',
      async command => {
        const tool = createRunCommandTool({ allowedCommands: ['echo'], allowedBasePaths: [process.cwd()] });
        const res = await run(tool, { command, cwd: process.cwd() });
        expect(res.success).toBe(false);
        expect(res.message).toMatch(/cmd\.exe expansion|quotes in the command name/);
      },
    );

    it('executes an allowed command with a quoted argument under native cmd.exe', async () => {
      const tool = createRunCommandTool({ allowedCommands: ['echo'], allowedBasePaths: [process.cwd()] });
      const res = await run(tool, { command: 'echo "hello world"', cwd: process.cwd() });
      expect(res.success).toBe(true);
      expect(res.stdout).toContain('hello world');
    });
  });

  it.skipIf(process.platform === 'win32')(
    'does not strip trailing dots on POSIX when matching the allowlist',
    async () => {
      const tool = createRunCommandTool({ allowedCommands: ['echo'] });
      const res = await run(tool, { command: './echo. x' });
      expect(res.success).toBe(false);
      expect(res.message).toContain('not in the allowed commands list');
    },
  );

  it.each(['"rm" x', 'r"m" x', '"r"m x', "r'm' x"])('blocks %s in default mode', async command => {
    const res = await run(createRunCommandTool(), { command });
    expect(res.success).toBe(false);
    expect(res.message).toContain("'rm' is not permitted");
  });

  it('applies the allowlist to Windows-path invocations', async () => {
    const tool = createRunCommandTool({ allowUnsafeCharacters: true, allowedCommands: ['git'] });
    const res = await run(tool, { command: 'C:\\tools\\node.exe -v' });
    expect(res.success).toBe(false);
    expect(res.message).toContain('not in the allowed commands list');
  });

  it('rejects unsafe characters on every call', async () => {
    const tool = createRunCommandTool();
    for (let i = 0; i < 4; i++) {
      const res = await run(tool, { command: 'echo a; echo b' });
      expect(res.success).toBe(false);
      expect(res.message).toContain('unsafe characters');
    }
  });

  it('runs commands inside allowed base paths and rejects others', async () => {
    const tool = createRunCommandTool({ allowedBasePaths: [process.cwd()] });
    const ok = await run(tool, { command: 'node -v', cwd: process.cwd() });
    expect(ok.success).toBe(true);
    const bad = await run(tool, { command: 'node -v', cwd: path.resolve(process.cwd(), '..') });
    expect(bad.success).toBe(false);
    expect(bad.message).toContain('not within allowed paths');
  });

  it.each([
    'sh -c true',
    'bash -c true',
    'env true',
    'xargs echo',
    'printenv',
    'nohup true',
    'timeout 1 true',
    'command rm x',
    'builtin echo x',
    'time true',
    '. ./file',
    "trap 'rm x' EXIT",
    '! rm x',
    'coproc rm x',
    'call del x',
    'start notepad',
    'if exist x del x',
    'runas /user:admin cmd',
    'wsl rm x',
  ])('blocks the launcher in %s', async command => {
    const res = await run(createRunCommandTool(), { command });
    expect(res.success).toBe(false);
    expect(res.message).toContain('is not permitted');
  });

  it.each(['X=1 rm x', '  X=1 echo hi', 'X+=1 echo hi', 'X=1 command sh -c true', 'X= echo hi'])(
    'rejects the leading assignment in %s',
    async command => {
      const res = await run(createRunCommandTool(), { command });
      expect(res.success).toBe(false);
      expect(res.message).toContain('leading variable assignment is not permitted');
    },
  );

  describe('environment', () => {
    const key = 'MASTRA_RUN_COMMAND_TEST_SECRET';
    beforeEach(() => {
      process.env[key] = 'secret-value';
    });
    afterEach(() => {
      delete process.env[key];
    });

    const printEnv = (name: string) => ({ command: `node -p process.env.${name}` });

    it('does not pass other process.env variables to commands', async () => {
      const res = await run(createRunCommandTool(), printEnv(key));
      expect(res.success).toBe(true);
      expect(res.stdout.trim()).toBe('undefined');
    });

    it('keeps PATH', async () => {
      const res = await run(createRunCommandTool(), printEnv('PATH'));
      expect(res.stdout.trim()).toBe(process.env.PATH);
    });

    it('passes variables listed in env', async () => {
      const res = await run(createRunCommandTool({ env: { [key]: process.env[key] } }), printEnv(key));
      expect(res.stdout.trim()).toBe('secret-value');
    });
  });
});
