import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { DEFAULT_CONFIG_DIR } from '../constants.js';
import { isPathWithinRoot } from './path-security.js';

/**
 * Metadata for a slash command
 */
export interface SlashCommandMetadata {
  /** Command name (e.g., "git:commit") */
  name: string;
  /** Human-readable description */
  description: string;
  /** The command template with variables */
  template: string;
  /** Source file path */
  sourcePath: string;
  /** Namespace derived from directory structure */
  namespace?: string;
  /** Whether this command should also be exposed as /goal/<name> */
  goal?: boolean;
}

/**
 * Parse a command file and extract metadata and template
 * Supports both frontmatter-based and plain markdown files
 */
export async function parseCommandFile(filePath: string, baseDir?: string): Promise<SlashCommandMetadata | null> {
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    const trimmedContent = content.trim();

    // Check if file has frontmatter (starts with ---)
    if (!trimmedContent.startsWith('---')) {
      // No frontmatter - treat entire file as template
      // Derive name from file path
      const name = baseDir ? extractCommandName(filePath, baseDir) : path.basename(filePath, '.md');

      return {
        name,
        description: '',
        template: content,
        sourcePath: filePath,
      };
    }

    // Split frontmatter and template
    const parts = content.split('---');
    if (parts.length < 3) {
      return null;
    }

    const frontmatter = parts[1]!.trim();
    const template = parts.slice(2).join('---').trim();

    // Parse YAML frontmatter
    const metadata = parseYaml(frontmatter) as Record<string, unknown>;

    // Derive name from file path if not specified in frontmatter
    let name: string;
    if (typeof metadata?.name === 'string' && metadata.name) {
      name = metadata.name;
    } else if (baseDir) {
      name = extractCommandName(filePath, baseDir);
    } else {
      name = path.basename(filePath, '.md');
    }

    return {
      name,
      description: typeof metadata?.description === 'string' ? metadata.description : '',
      template,
      sourcePath: filePath,
      namespace: typeof metadata?.namespace === 'string' ? metadata.namespace : undefined,
      goal: metadata?.goal === true,
    };
  } catch (error) {
    console.error(`Error parsing command file ${filePath}:`, error);
    return null;
  }
}

/**
 * Extract command name from file path
 * Converts path like "git/commit.md" to "git:commit"
 */
export function extractCommandName(filePath: string, baseDir: string): string {
  const relativePath = path.relative(baseDir, filePath);
  const dirName = path.dirname(relativePath);
  const baseName = path.basename(relativePath, '.md');

  if (dirName === '.' || dirName === '') {
    return baseName;
  }

  // Replace path separators with colons for namespacing
  const namespace = dirName.replace(/[\\/]/g, ':');
  return `${namespace}:${baseName}`;
}

/**
 * Recursively scan a directory for command files.
 * @param dirPath - Current directory to scan
 * @param rootDir - Original root commands directory (used for namespace derivation).
 *                  When omitted the first call sets it to dirPath.
 */
export interface ScanCommandDirectoryOptions {
  allowedRoot?: string;
  visitedDirectories?: Set<string>;
}

export async function scanCommandDirectory(
  dirPath: string,
  rootDir?: string,
  options: ScanCommandDirectoryOptions = {},
): Promise<SlashCommandMetadata[]> {
  const baseDir = rootDir ?? dirPath;
  const commands: SlashCommandMetadata[] = [];
  const visitedDirectories = options.visitedDirectories ?? new Set<string>();

  try {
    const realDirectory = await fs.realpath(dirPath);
    const realAllowedRoot = options.allowedRoot ? await fs.realpath(options.allowedRoot) : undefined;
    if (realAllowedRoot && !isPathWithinRoot(realDirectory, realAllowedRoot)) return commands;
    if (visitedDirectories.has(realDirectory)) return commands;
    visitedDirectories.add(realDirectory);

    // readdir order depends on the runtime and filesystem; sort so the command order is stable.
    const entries = (await fs.readdir(dirPath, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );

    for (const entry of entries) {
      if (entry.name === 'node_modules') continue;

      const fullPath = path.join(dirPath, entry.name);
      const stats = entry.isSymbolicLink() ? await fs.stat(fullPath).catch(() => null) : entry;
      if (!stats) continue;

      if (stats.isDirectory()) {
        // Recursively scan subdirectories, preserving the root directory for namespace derivation
        const subCommands = await scanCommandDirectory(fullPath, baseDir, {
          ...options,
          visitedDirectories,
        });
        commands.push(...subCommands);
      } else if (entry.name.endsWith('.md') && stats.isFile()) {
        if (realAllowedRoot) {
          const realFile = await fs.realpath(fullPath).catch(() => null);
          if (!realFile || !isPathWithinRoot(realFile, realAllowedRoot)) continue;
        }

        // Parse markdown command files, passing the root commands dir as baseDir for name derivation
        const command = await parseCommandFile(fullPath, baseDir);
        if (command) {
          commands.push(command);
        }
      }
    }
  } catch {
    // Directory doesn't exist or can't be read - silently skip
  }

  return commands;
}
/**
 * Load custom slash commands from all configured directories
 * Priority: mastra project > claude project > opencode project > mastra user > claude user > opencode user
 */
export async function loadCustomCommands(
  projectDir?: string,
  configDirName = DEFAULT_CONFIG_DIR,
  extraCommandDirs: string[] = [],
): Promise<SlashCommandMetadata[]> {
  // Use a Map so later (higher priority) sources override earlier ones with the same name
  const commandMap = new Map<string, SlashCommandMetadata>();

  const addCommands = (newCommands: SlashCommandMetadata[]) => {
    for (const cmd of newCommands) {
      commandMap.set(cmd.name, cmd);
    }
  };

  const homeDir = process.env.HOME || process.env.USERPROFILE;

  // 1. Load from opencode user directory ~/.opencode/command (lowest priority)
  if (homeDir) {
    const opencodeUserDir = path.join(homeDir, '.opencode', 'command');
    const opencodeUserCommands = await scanCommandDirectory(opencodeUserDir);
    addCommands(opencodeUserCommands);
  }

  // 2. Load from claude user directory ~/.claude/commands (Claude Code compat)
  if (homeDir) {
    const claudeUserDir = path.join(homeDir, '.claude', 'commands');
    const claudeUserCommands = await scanCommandDirectory(claudeUserDir);
    addCommands(claudeUserCommands);
  }

  // 3. Load from mastra user directory ~/<configDirName>/commands
  if (homeDir) {
    const mastraUserDir = path.join(homeDir, configDirName, 'commands');
    const mastraUserCommands = await scanCommandDirectory(mastraUserDir);
    addCommands(mastraUserCommands);
  }

  // 4. Load from opencode project directory .opencode/command
  if (projectDir) {
    const opencodeProjectDir = path.join(projectDir, '.opencode', 'command');
    const opencodeProjectCommands = await scanCommandDirectory(opencodeProjectDir, undefined, {
      allowedRoot: projectDir,
    });
    addCommands(opencodeProjectCommands);
  }

  // 5. Load from claude project directory .claude/commands (Claude Code compat)
  if (projectDir) {
    const claudeProjectDir = path.join(projectDir, '.claude', 'commands');
    const claudeProjectCommands = await scanCommandDirectory(claudeProjectDir, undefined, {
      allowedRoot: projectDir,
    });
    addCommands(claudeProjectCommands);
  }

  // 6. Load from mastra project directory <configDirName>/commands
  if (projectDir) {
    const mastraProjectDir = path.join(projectDir, configDirName, 'commands');
    const mastraProjectCommands = await scanCommandDirectory(mastraProjectDir, undefined, {
      allowedRoot: projectDir,
    });
    addCommands(mastraProjectCommands);
  }

  // 7. Load from active plugin command directories (highest priority)
  for (const commandsDir of extraCommandDirs) {
    addCommands(await scanCommandDirectory(commandsDir, undefined, { allowedRoot: commandsDir }));
  }

  return Array.from(commandMap.values());
}

/**
 * Get the commands directory path for a project
 */
export function getProjectCommandsDir(projectDir: string, configDirName = DEFAULT_CONFIG_DIR): string {
  return path.join(projectDir, configDirName, 'commands');
}

/**
 * Initialize a commands directory with an example command
 */
export async function initCommandsDirectory(projectDir: string, configDirName = DEFAULT_CONFIG_DIR): Promise<void> {
  const commandsDir = getProjectCommandsDir(projectDir, configDirName);

  try {
    await fs.mkdir(commandsDir, { recursive: true });

    // Create an example command
    const examplePath = path.join(commandsDir, 'example.md');
    const exampleContent = `---
name: example
description: An example slash command
---

This is an example slash command template.
You can use variables like \$ARGUMENTS or \$1, \$2 for positional args.
You can also include file content with @filename.
Shell commands with !command will be executed and output included.
`;

    try {
      await fs.access(examplePath);
      // File already exists, don't overwrite
    } catch {
      await fs.writeFile(examplePath, exampleContent, 'utf-8');
    }
  } catch (error) {
    console.error('Error initializing commands directory:', error);
  }
}
