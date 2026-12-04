/**
 * Node.js-specific tool for running shell commands.
 * This file is separated from validation.ts to avoid bundling Node.js
 * dependencies into browser builds.
 *
 * @security WARNING: This tool executes shell commands and can be dangerous.
 * - NEVER use with untrusted input or in multi-tenant environments
 * - Always configure allowedCommands to restrict executable commands
 * - Always set allowedBasePaths to restrict working directories
 * - Consider running in a sandboxed environment (container, VM)
 * - Review all commands that agents may construct before deployment
 */

import { exec } from 'node:child_process';
import nodePath from 'node:path';
import { promisify } from 'node:util';

import { z } from 'zod/v4';

import { createTool } from '../../tools';

const execAsync = promisify(exec);

/**
 * Characters that could enable shell injection attacks.
 * These are rejected when found in command input.
 */
const DANGEROUS_PATTERNS = [
  /[;&|`$(){}[\]<>]/, // Shell metacharacters
  /\n|\r/, // Newlines (command chaining)
  /\\(?![ ])/, // Backslashes (except escaped spaces)
];

/**
 * Commands that are inherently dangerous and blocked by default.
 */
const BLOCKED_COMMANDS = [
  'rm',
  'rmdir',
  'del',
  'format',
  'mkfs',
  'dd',
  'shutdown',
  'reboot',
  'halt',
  'poweroff',
  'init',
  'kill',
  'killall',
  'pkill',
  'chmod',
  'chown',
  'chgrp',
  'sudo',
  'su',
  'passwd',
  'useradd',
  'userdel',
  'usermod',
  'groupadd',
  'visudo',
  'crontab',
  'systemctl',
  'service',
  'curl',
  'wget',
  'nc',
  'netcat',
  'ssh',
  'scp',
  'ftp',
  'telnet',
  'eval',
  'source',
  'exec',
  // Shell builtins that run another command or file.
  'command',
  'builtin',
  'time',
  'trap',
  'coproc',
  '!',
  '.',
  // Shells and launchers that run another command given as an argument.
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'csh',
  'tcsh',
  'fish',
  'busybox',
  'env',
  'printenv',
  'xargs',
  'nohup',
  'nice',
  'timeout',
  'setsid',
  'stdbuf',
  'doas',
  'pkexec',
  'cmd',
  'powershell',
  'pwsh',
  // cmd.exe builtins and Windows launchers that run another command named after them.
  'call',
  'start',
  'if',
  'runas',
  'wsl',
];

/**
 * Environment variables passed to commands by default. Everything else in
 * `process.env` (API keys, tokens) stays out unless listed in `env`.
 */
const DEFAULT_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'WINDIR',
];

function buildCommandEnv(extra: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && DEFAULT_ENV_KEYS.includes(key.toUpperCase())) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) continue;
    // Windows env names are case-insensitive; drop an inherited `Path` when `PATH` is overridden.
    if (process.platform === 'win32') {
      for (const existing of Object.keys(env)) {
        if (existing !== key && existing.toUpperCase() === key.toUpperCase()) delete env[existing];
      }
    }
    env[key] = value;
  }
  return env;
}

export interface RunCommandToolOptions {
  /**
   * Allowlist of command prefixes that are permitted.
   * If empty, all non-blocked commands are allowed (less secure).
   * @example ['git', 'npm', 'node', 'ls', 'cat', 'echo']
   */
  allowedCommands?: string[];

  /**
   * Base paths where command execution is permitted.
   * The cwd parameter must resolve to a path under one of these directories.
   * If empty, any cwd is allowed (less secure).
   * @example ['/home/user/projects', '/tmp/workspace']
   */
  allowedBasePaths?: string[];

  /**
   * Additional commands to block beyond the default blocklist.
   */
  additionalBlockedCommands?: string[];

  /**
   * Maximum execution time in milliseconds.
   * @default 30000 (30 seconds)
   */
  maxTimeout?: number;

  /**
   * Maximum buffer size for stdout/stderr in bytes.
   * @default 1048576 (1MB)
   */
  maxBuffer?: number;

  /**
   * Extra environment variables for commands. By default commands only get
   * basic variables such as `PATH`, `HOME` and locale settings from the current
   * process, not the rest of `process.env`.
   * @example { NODE_ENV: 'development', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND }
   */
  env?: Record<string, string | undefined>;

  /**
   * Whether to allow potentially dangerous shell metacharacters.
   * Setting this to true is NOT recommended.
   * @default false
   */
  allowUnsafeCharacters?: boolean;
}

/**
 * Validates that a path is under one of the allowed base paths.
 */
export function isPathAllowed(
  targetPath: string,
  allowedBasePaths: string[],
  pathImpl: typeof nodePath.posix = nodePath,
): boolean {
  if (allowedBasePaths.length === 0) return true;

  const target = pathImpl.resolve(targetPath);
  return allowedBasePaths.some(basePath => {
    const rel = pathImpl.relative(pathImpl.resolve(basePath), target);
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + pathImpl.sep) && !pathImpl.isAbsolute(rel));
  });
}

/**
 * Characters that `cmd.exe` rewrites before it picks the program to run: `%VAR%`
 * and `!VAR!` expand variables (`%COMSPEC%` launches `cmd.exe`) and `^` escapes
 * the next character (`r^m` runs `rm`). Rejected on Windows in default mode so
 * the command word we validate is the one the shell executes.
 */
const WINDOWS_SHELL_EXPANSION = /[%!^]/;

/**
 * Returns why `cmd.exe` could run a different program than the command word
 * validation saw, or `undefined` when the command is safe to hand to it.
 * Only applies on Windows; POSIX shells are covered by `DANGEROUS_PATTERNS`.
 */
export function findWindowsShellRewrite(
  command: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'win32') return undefined;
  if (WINDOWS_SHELL_EXPANSION.test(command)) {
    return 'contains cmd.exe expansion or escape characters (%, !, ^)';
  }
  // cmd.exe does not treat `'` as a quote and parses `"` differently from POSIX
  // shells, so a quoted command word may not name the program we validated.
  const firstWord = command.trim().split(/\s/, 1)[0] ?? '';
  if (/["']/.test(firstWord)) {
    return 'quotes in the command name are not permitted on Windows';
  }
  return undefined;
}

/** Matches a command that starts with a shell variable assignment such as `X=1 cmd`. */
const LEADING_ASSIGNMENT = /^\s*[A-Za-z_][A-Za-z0-9_]*\+?=/;

/**
 * Extracts the base command from a command string, handling both `/` and `\\`
 * separators and common Windows executable extensions.
 */
export function extractBaseCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
  stripExtension = true,
): string {
  const trimmed = command.trim();
  // Read the first shell word: whitespace ends it only outside quotes, and quote
  // characters are dropped, since the shell joins `r"m"` / `"r"m` into `rm`.
  let baseCmd = '';
  let quote = '';
  for (const ch of trimmed) {
    if (quote) {
      if (ch === quote) quote = '';
      else baseCmd += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      break;
    } else {
      baseCmd += ch;
    }
  }
  const lastSep = Math.max(baseCmd.lastIndexOf('/'), baseCmd.lastIndexOf('\\'));
  const name = lastSep === -1 ? baseCmd : baseCmd.substring(lastSep + 1);
  const lower = name.toLowerCase();
  if (platform !== 'win32') return lower;
  // Windows ignores trailing dots/spaces and resolves executable extensions (`rm.exe.` runs `rm.exe`).
  // On POSIX these are distinct files, so normalizing there would let `./echo.` match an `echo` allowlist entry.
  let end = lower.length;
  while (end > 0 && (lower[end - 1] === '.' || lower[end - 1] === ' ')) end--;
  const trimmedName = lower.slice(0, end);
  return stripExtension ? trimmedName.replace(/\.(exe|cmd|bat|com)$/, '') : trimmedName;
}

/**
 * Creates a tool that lets agents run shell commands with security restrictions.
 *
 * @security WARNING: This tool executes shell commands. Even with restrictions,
 * it should NEVER be used with untrusted input. Always:
 * - Configure allowedCommands to restrict which commands can run
 * - Configure allowedBasePaths to restrict working directories
 * - Review agent prompts to understand what commands may be generated
 * - Consider additional sandboxing (containers, VMs) for production use
 *
 * @example
 * ```typescript
 * // Secure configuration with allowlists
 * const agent = new Agent({
 *   tools: {
 *     runCommand: createRunCommandTool({
 *       allowedCommands: ['git', 'npm', 'node'],
 *       allowedBasePaths: ['/home/user/project'],
 *       maxTimeout: 10000,
 *     }),
 *   },
 * });
 * ```
 */
export function createRunCommandTool(options: RunCommandToolOptions = {}) {
  const {
    allowedCommands = [],
    allowedBasePaths = [],
    additionalBlockedCommands = [],
    maxTimeout = 30000,
    maxBuffer = 1024 * 1024, // 1MB
    allowUnsafeCharacters = false,
    env: extraEnv = {},
  } = options;

  // Normalize configured names the same way as commands so `tool.exe` still matches on Windows.
  const blockedCommands = new Set([...BLOCKED_COMMANDS, ...additionalBlockedCommands.map(c => extractBaseCommand(c))]);
  // An allowlist entry with an explicit extension (`safe.cmd`) only permits that exact file,
  // so it can't authorize `safe.exe` or a bare `safe` that Windows might resolve to another file.
  const allowedEntries = allowedCommands.map(c => ({
    name: extractBaseCommand(c),
    full: extractBaseCommand(c, process.platform, false),
  }));

  return createTool({
    id: 'run-command',
    description:
      'Execute a shell command and return the result. Only permitted commands in allowed directories can be executed.',
    inputSchema: z.object({
      command: z.string().describe('The shell command to execute'),
      timeout: z.number().default(30000).describe('Timeout in milliseconds (capped by server configuration)'),
      cwd: z.string().optional().describe('Working directory (must be within allowed paths)'),
    }),
    execute: async ({ command, timeout, cwd }) => {
      // Validate: reject dangerous characters
      if (!allowUnsafeCharacters) {
        for (const pattern of DANGEROUS_PATTERNS) {
          if (pattern.test(command)) {
            return {
              success: false,
              exitCode: 1,
              stdout: '',
              stderr: '',
              message: `Command rejected: contains potentially unsafe characters. Pattern: ${pattern.source}`,
            };
          }
        }
      }

      // On Windows, `cmd.exe` expands and unescapes the command before choosing the
      // program, so the word checked below must already be what it will run.
      if (!allowUnsafeCharacters) {
        const rewrite = findWindowsShellRewrite(command);
        if (rewrite) {
          return {
            success: false,
            exitCode: 1,
            stdout: '',
            stderr: '',
            message: `Command rejected: ${rewrite}`,
          };
        }
      }

      // A leading `NAME=value` is a shell assignment: the shell then runs the next word as the
      // command, which the first-word check below would not see.
      if (LEADING_ASSIGNMENT.test(command)) {
        return {
          success: false,
          exitCode: 1,
          stdout: '',
          stderr: '',
          message: 'Command rejected: a leading variable assignment is not permitted for security reasons',
        };
      }

      // Validate: extract and check base command
      const baseCommand = extractBaseCommand(command);

      // Check blocked commands
      if (blockedCommands.has(baseCommand)) {
        return {
          success: false,
          exitCode: 1,
          stdout: '',
          stderr: '',
          message: `Command rejected: '${baseCommand}' is not permitted for security reasons`,
        };
      }

      // Check allowlist if configured
      if (allowedCommands.length > 0) {
        const fullCommand = extractBaseCommand(command, process.platform, false);
        const isAllowed = allowedEntries.some(entry =>
          entry.full === entry.name ? entry.name === baseCommand : entry.full === fullCommand,
        );
        if (!isAllowed) {
          return {
            success: false,
            exitCode: 1,
            stdout: '',
            stderr: '',
            message: `Command rejected: '${baseCommand}' is not in the allowed commands list`,
          };
        }
      }

      // Validate: check cwd against allowed base paths
      if (cwd && !isPathAllowed(cwd, allowedBasePaths)) {
        return {
          success: false,
          exitCode: 1,
          stdout: '',
          stderr: '',
          message: `Command rejected: working directory '${cwd}' is not within allowed paths`,
        };
      }

      // Apply timeout cap
      const effectiveTimeout = Math.min(timeout || maxTimeout, maxTimeout);

      try {
        const { stdout, stderr } = await execAsync(command, {
          timeout: effectiveTimeout,
          cwd,
          maxBuffer,
          env: buildCommandEnv(extraEnv),
        });
        return {
          success: true,
          exitCode: 0,
          stdout: stdout.slice(-3000),
          stderr: stderr.slice(-1000),
        };
      } catch (error: any) {
        return {
          success: false,
          exitCode: error.code,
          stdout: error.stdout?.slice(-2000),
          stderr: error.stderr?.slice(-2000),
          message: error.message,
        };
      }
    },
  });
}
