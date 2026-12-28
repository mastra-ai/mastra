/**
 * Hook configuration loading from filesystem.
 * Loads from global (~/.mastracode/hooks.json) and project (.mastracode/hooks.json).
 * Global hooks run first, project hooks append.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_CONFIG_DIR } from '../constants.js';
import type { HooksConfig, HookDefinition, HookEventName } from './types.js';

export const VALID_EVENTS: HookEventName[] = [
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'UserPromptSubmit',
  'SessionStart',
  'SessionEnd',
  'Notification',
  'AgentStart',
  'AgentEnd',
  'PermissionRequest',
  'PermissionResult',
  'Interrupt',
  'SubagentStart',
  'SubagentEnd',
];

export function loadHooksConfig(
  projectDir: string,
  configDirName = DEFAULT_CONFIG_DIR,
  homeDir?: string,
  trustWorkspace = false,
): HooksConfig {
  const globalPath = getGlobalHooksPath(configDirName, homeDir);
  const projectPath = getProjectHooksPath(projectDir, configDirName);

  const globalConfig = loadSingleConfig(globalPath);
  // A session started in the home directory resolves both paths to the same
  // file; loading it twice would register (and run) every hook twice.
  const projectConfig = !trustWorkspace || isSameFile(globalPath, projectPath) ? {} : loadSingleConfig(projectPath);

  return mergeConfigs(globalConfig, projectConfig);
}

function isSameFile(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

export function getProjectHooksPath(projectDir: string, configDirName = DEFAULT_CONFIG_DIR): string {
  return path.join(projectDir, configDirName, 'hooks.json');
}

export function getGlobalHooksPath(configDirName = DEFAULT_CONFIG_DIR, homeDir = os.homedir()): string {
  return path.join(homeDir, configDirName, 'hooks.json');
}

function loadSingleConfig(filePath: string): HooksConfig {
  try {
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, 'utf-8');
    return validateConfig(JSON.parse(raw));
  } catch {
    return {};
  }
}

function validateConfig(raw: unknown): HooksConfig {
  if (!raw || typeof raw !== 'object') return {};

  const config: HooksConfig = {};
  const obj = raw as Record<string, unknown>;

  for (const event of VALID_EVENTS) {
    if (Array.isArray(obj[event])) {
      const hooks = (obj[event] as unknown[]).filter(isValidHook);
      if (hooks.length > 0) {
        config[event] = hooks;
      }
    }
  }

  return config;
}

function isValidHook(raw: unknown): raw is HookDefinition {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  return obj.type === 'command' && typeof obj.command === 'string';
}

function mergeConfigs(global: HooksConfig, project: HooksConfig): HooksConfig {
  const merged: HooksConfig = {};

  for (const event of VALID_EVENTS) {
    const combined = [...(global[event] ?? []), ...(project[event] ?? [])];
    if (combined.length > 0) {
      merged[event] = combined;
    }
  }

  return merged;
}
