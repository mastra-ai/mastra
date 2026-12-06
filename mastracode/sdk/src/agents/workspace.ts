import fs, { existsSync } from 'node:fs';
import os from 'node:os';
import path, { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolsInput } from '@mastra/core/agent';
import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import type { Mastra } from '@mastra/core/mastra';
import { SkillsProcessor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import { Workspace, LocalFilesystem, LocalSandbox, createWorkspaceTools } from '@mastra/core/workspace';
import type { AnyWorkspace, LSPConfig, SkillSource } from '@mastra/core/workspace';
import { DEFAULT_CONFIG_DIR } from '../constants.js';
import { loadSettings, resolveLspSetting } from '../onboarding/settings.js';
import type { MastraCodeState } from '../schema.js';
import { isPathWithinRoot } from '../utils/path-security.js';
import { getPlansDir } from '../utils/plans.js';

import {
  formatMastraCodeSkillLocation,
  formatPluginSkillLocation,
  pluginSkillRootLabels,
} from './plugin-skill-roots.js';
import type { PluginSkillRoot } from './plugin-skill-roots.js';
import { createMastraCodeWorkspaceTools, GOAL_JUDGE_READONLY_TOOLS } from './tool-availability.js';

// =============================================================================
// Sandbox Environment
// =============================================================================

function buildSandboxEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // Explicit overrides for non-interactive subprocess execution
    FORCE_COLOR: '1',
    CLICOLOR_FORCE: '1',
    TERM: process.env.TERM || 'xterm-256color',
    CI: 'true',
    NONINTERACTIVE: '1',
    DEBIAN_FRONTEND: 'noninteractive',
  };
}

// =============================================================================
// Create Workspace with Skills
// =============================================================================

// We support multiple skill locations for compatibility:
// 1. Project-local: <configDir>/skills (project-specific mastracode skills)
// 2. Project-local: .claude/skills (Claude Code compatible skills)
// 3. Project-local: .agents/skills (Agent Skills spec compatible)
// 4. Global: ~/<configDir>/skills (user-wide mastracode skills)
// 5. Global: ~/.claude/skills (user-wide Claude Code skills)
// 6. Global: ~/.agents/skills (user-wide Agent Skills spec compatible)

// Mastra's LocalSkillSource.readdir uses Node's Dirent.isDirectory() which
// returns false for symlinks. Tools like `npx skills add` install skills as
// symlinks, so we need to resolve them. For each symlinked skill directory,
// we add the real (resolved) parent path as an additional skill scan path.
function collectSkillPaths(skillsDirs: string[], allowedRoot?: string): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  let realAllowedRoot: string | undefined;

  if (allowedRoot) {
    try {
      realAllowedRoot = fs.realpathSync(allowedRoot);
    } catch {
      return [];
    }
  }

  for (const skillsDir of skillsDirs) {
    const skillsDirExists = fs.existsSync(skillsDir);
    if (skillsDirExists && realAllowedRoot) {
      try {
        const realSkillsDir = fs.realpathSync(skillsDir);
        if (!isPathWithinRoot(realSkillsDir, realAllowedRoot)) continue;
      } catch {
        continue;
      }
    }

    const resolved = path.resolve(skillsDir);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      paths.push(skillsDir);
    }

    if (!skillsDirExists) continue;

    try {
      const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isSymbolicLink()) {
          try {
            const linkPath = path.join(skillsDir, entry.name);
            const realPath = fs.realpathSync(linkPath);
            if (realAllowedRoot && !isPathWithinRoot(realPath, realAllowedRoot)) continue;
            const stat = fs.statSync(realPath);
            if (stat.isDirectory()) {
              const realParent = path.dirname(realPath);
              if (realAllowedRoot && !isPathWithinRoot(realParent, realAllowedRoot)) continue;
              if (!seen.has(realParent)) {
                seen.add(realParent);
                paths.push(realParent);
              }
            }
          } catch {
            continue;
          }
        }
      }
    } catch {
      // Ignore errors during symlink resolution
    }
  }

  return paths;
}

// Build skill paths dynamically based on configDir and projectPath
export function buildSkillPaths(
  projectPath: string,
  configDir: string,
  homeDir = os.homedir(),
  pluginSkillPaths: string[] = [],
): string[] {
  const mastraCodeLocalSkillsPath = path.join(projectPath, configDir, 'skills');
  const claudeLocalSkillsPath = path.join(projectPath, '.claude', 'skills');
  const agentSkillsLocalPath = path.join(projectPath, '.agents', 'skills');
  const mastraCodeGlobalSkillsPath = path.join(homeDir, configDir, 'skills');
  const claudeGlobalSkillsPath = path.join(homeDir, '.claude', 'skills');
  const agentSkillsGlobalPath = path.join(homeDir, '.agents', 'skills');

  const paths = [
    ...collectSkillPaths([mastraCodeLocalSkillsPath, claudeLocalSkillsPath, agentSkillsLocalPath], projectPath),
    ...collectSkillPaths([mastraCodeGlobalSkillsPath, claudeGlobalSkillsPath, agentSkillsGlobalPath]),
    ...pluginSkillPaths.flatMap(pluginSkillPath => collectSkillPaths([pluginSkillPath], pluginSkillPath)),
  ];

  const seenPaths = new Set<string>();
  return paths.filter(skillPath => {
    let resolved: string;
    try {
      resolved = fs.realpathSync(skillPath);
    } catch {
      resolved = path.resolve(skillPath);
    }
    if (seenPaths.has(resolved)) return false;
    seenPaths.add(resolved);
    return true;
  });
}

export interface WorkspaceSkillExtension {
  /** Distinguishes extended workspaces from the default resolver cache. */
  id: string;
  /** Additional read-only skill roots prepended to normal project/global skill roots. */
  paths: string[];
  /** Compose the additional roots with the workspace's normal skill source. */
  createSource: (fallback: SkillSource, fallbackSkillRoots: string[]) => SkillSource;
}

/**
 * Paths the agent is always allowed to access (in addition to the project root
 * and any per-thread sandboxAllowedPaths). The OS temp directory is included
 * so the agent can use it as a scratchpad without requesting access every time.
 */
const DEFAULT_ALLOWED_PATHS: string[] = [os.tmpdir(), '/tmp', getPlansDir()].reduce<string[]>((acc, p) => {
  const resolved = path.resolve(p);
  if (!acc.includes(resolved)) acc.push(resolved);
  return acc;
}, []);

const WORKSPACE_ID_PREFIX = 'mastra-code-workspace';

/** Labels for allowed paths in each workspace filesystem's instructions, updated whenever the workspace is resolved. */
const allowedPathLabels = new WeakMap<LocalFilesystem, Record<string, string>>();

/**
 * Show each labelled allowed path by its label in the filesystem instructions. Access is unchanged;
 * only the text differs. When the default text does not hold the allowed-paths list as expected,
 * it is returned as is.
 */
export function labelAllowedPaths(
  defaultInstructions: string,
  allowedPaths: readonly string[],
  labels: Record<string, string> | undefined,
): string {
  if (!labels || allowedPaths.length === 0) return defaultInstructions;
  const byPath = new Map(Object.entries(labels).map(([root, label]) => [path.resolve(root), label]));
  const list = `following allowed paths: ${allowedPaths.join(', ')}.`;
  if (!defaultInstructions.includes(list)) return defaultInstructions;
  const shown = allowedPaths.map(p => byPath.get(path.resolve(p)) ?? p);
  return defaultInstructions.replace(list, () => `following allowed paths: ${shown.join(', ')}.`);
}

/**
 * Plugin skills are listed by plugin name (see {@link formatPluginSkillLocation}), so the catalog no
 * longer says where their files are. This source adds the folder to the end of a plugin skill's
 * SKILL.md, so activating the skill names it and its scripts can be run. The line lands in the
 * conversation with the activation, never in the system prompt. Other skills are read unchanged.
 */
function withPluginSkillFolders(source: SkillSource, roots: PluginSkillRoot[]): SkillSource {
  return {
    exists: p => source.exists(p),
    stat: p => source.stat(p),
    readdir: p => source.readdir(p),
    ...(source.realpath ? { realpath: (p: string) => source.realpath!(p) } : {}),
    async readFile(p) {
      const content = await source.readFile(p);
      if (path.basename(p) !== 'SKILL.md') return content;
      const folder = path.dirname(p);
      if (formatPluginSkillLocation({ path: folder }, roots) === undefined) return content;
      const text = typeof content === 'string' ? content : content.toString('utf-8');
      return `${text.trimEnd()}\n\nSkill folder: ${folder}\n`;
    },
  };
}

/**
 * The skills catalog processor for the Mastra Code agent. Plugin skills are listed by plugin name
 * (`plugin:<plugin>/<dir>/SKILL.md`) instead of their install path, which changes with each plugin
 * release. Other skills keep their absolute location. The `skill` and `skill_read` tools resolve
 * each listed location back to the skill this workspace loaded.
 */
export function mastraCodeSkillsProcessor({
  workspace,
  requestContext,
}: {
  workspace: AnyWorkspace | undefined;
  requestContext: RequestContext;
}): SkillsProcessor | undefined {
  if (!workspace?.skills) return undefined;
  return new SkillsProcessor({
    workspace,
    formatLocation: skill => formatMastraCodeSkillLocation(skill, { requestContext }) ?? `${skill.path}/SKILL.md`,
  });
}

/**
 * Detect the project's package runner from lock files.
 * Used as a fallback packageRunner for LSP when no binary is found locally or on PATH.
 */
function detectPackageRunner(projectPath: string): string | undefined {
  if (existsSync(join(projectPath, 'pnpm-lock.yaml'))) return 'pnpm dlx';
  if (existsSync(join(projectPath, 'bun.lockb')) || existsSync(join(projectPath, 'bun.lock'))) return 'bunx';
  if (existsSync(join(projectPath, 'yarn.lock'))) return 'yarn dlx';
  if (existsSync(join(projectPath, 'package-lock.json'))) return 'npx --yes';
  return 'npx --yes';
}

export async function getDynamicWorkspace({
  requestContext,
  mastra,
  skillExtension,
  backgroundToolsEnabled = false,
  plansDir,
  maxOutputTokens,
}: {
  requestContext: RequestContext;
  mastra?: Mastra;
  skillExtension?: WorkspaceSkillExtension;
  backgroundToolsEnabled?: boolean;
  /** Host-configured plans directory the plan-mode write guard allows. */
  plansDir?: string;
  /** Token cap for workspace tool output. Defaults to the core limit (2,000). */
  maxOutputTokens?: number;
}) {
  const ctx = requestContext.get('controller') as AgentControllerRequestContext<MastraCodeState> | undefined;
  const state = ctx?.getState();

  const rawProjectPath = state?.projectPath;

  if (!rawProjectPath) {
    throw new Error('Project path is required');
  }

  const projectPath = path.resolve(rawProjectPath);
  const configDir = state?.configDir ?? DEFAULT_CONFIG_DIR;
  const projectSkillPaths = buildSkillPaths(projectPath, configDir, state?.homeDir, state?.pluginSkillPaths ?? []);
  const skillPaths = [...(skillExtension?.paths ?? []), ...projectSkillPaths];
  const extensionId = skillExtension ? `-${skillExtension.id}` : '';
  const workspaceId = `${WORKSPACE_ID_PREFIX}-${projectPath}${extensionId}`;
  const sandboxPaths = state?.sandboxAllowedPaths ?? [];
  // Plugin skill folders stay allowed but are named by plugin, so a new plugin release does not change the instructions.
  const pluginSkillRoots = state?.pluginSkillRoots ?? [];
  const labels = pluginSkillRootLabels(pluginSkillRoots);
  const allowedPaths = [
    ...projectSkillPaths,
    ...DEFAULT_ALLOWED_PATHS,
    ...sandboxPaths.map((p: string) => path.resolve(p)),
  ];

  // All modes share the same workspace tool configuration.  Per-mode tool
  // visibility is enforced at LLM-call time via `availableTools` /
  // `activeTools` on the AgentController, not by mutating workspace capabilities.
  const workspaceTools = createMastraCodeWorkspaceTools(backgroundToolsEnabled, plansDir, { maxOutputTokens });

  // Reuse existing workspace if already registered (preserves ProcessManager state).
  // `optional` skips the error log on a miss; older cores ignore it and throw instead.
  let existing: Workspace<LocalFilesystem, LocalSandbox> | undefined;
  try {
    existing = mastra?.getWorkspaceById(workspaceId, { optional: true }) as
      | Workspace<LocalFilesystem, LocalSandbox>
      | undefined;
  } catch {
    // Not registered yet
  }

  if (existing) {
    existing.filesystem.setAllowedPaths(allowedPaths);
    allowedPathLabels.set(existing.filesystem, labels);
    existing.setToolsConfig(workspaceTools);
    return existing;
  }

  // LSP is opt-in. When disabled we pass `false` so core skips the dependency
  // check, the LSP manager, and the `lsp_inspect` tool entirely.
  const userLsp = resolveLspSetting(loadSettings().lsp);
  let lspConfig: LSPConfig | false = false;
  if (userLsp !== false) {
    const mcModulePath = join(dirname(fileURLToPath(import.meta.url)), '..');
    lspConfig = {
      maxOpenClients: 4,
      ...userLsp,
      packageRunner: userLsp.packageRunner || detectPackageRunner(projectPath), // Detected runner is the fallback — user's packageRunner always wins
      searchPaths: [mcModulePath, ...(userLsp.searchPaths ?? [])],
    };
  }

  // First call for this project — create the workspace
  const filesystem: LocalFilesystem = new LocalFilesystem({
    basePath: projectPath,
    allowedPaths,
    instructions: ({ defaultInstructions }) =>
      labelAllowedPaths(defaultInstructions, filesystem.allowedPaths, allowedPathLabels.get(filesystem)),
  });
  allowedPathLabels.set(filesystem, labels);
  const skillSource = withPluginSkillFolders(
    skillExtension ? skillExtension.createSource(filesystem, projectSkillPaths) : filesystem,
    pluginSkillRoots,
  );
  return new Workspace({
    id: workspaceId,
    name: 'Mastra Code Workspace',
    filesystem,
    sandbox: new LocalSandbox({
      timeout: 30_000,
      workingDirectory: projectPath,
      env: buildSandboxEnv(),
    }),
    tools: workspaceTools,
    skills: skillPaths,
    skillSource,
    lsp: lspConfig,
  });
}

/**
 * Resolver for the agent's `goal.tools` config. Builds the request's workspace
 * (same per-request resolution as the agent's own tools) and returns only the
 * read-only verification subset, remapped to mastracode's tool names (`view`,
 * `search_content`, etc.). Returns `undefined` when no workspace can be resolved
 * (e.g. no project path), keeping the default judge text-only rather than
 * throwing inside the goal step.
 */
export async function getGoalJudgeTools({
  requestContext,
  mastra,
}: {
  requestContext: RequestContext;
  mastra?: Mastra;
}): Promise<ToolsInput | undefined> {
  let workspace: Workspace;
  try {
    workspace = await getDynamicWorkspace({ requestContext, mastra });
  } catch {
    return undefined;
  }

  const allTools = await createWorkspaceTools(workspace, { requestContext, workspace });
  const readonly: ToolsInput = {};
  for (const name of GOAL_JUDGE_READONLY_TOOLS) {
    if (allTools[name]) readonly[name] = allTools[name];
  }
  return Object.keys(readonly).length > 0 ? readonly : undefined;
}
