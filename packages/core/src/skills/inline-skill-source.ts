/**
 * InlineSkillSource — in-memory SkillSource for code-defined skills.
 *
 * Serves skills created via `createSkill()` without any filesystem dependency.
 * Implements the SkillSource interface so it can be used with WorkspaceSkillsImpl.
 *
 * Directory layout emulation:
 * Each inline skill appears as a directory at `inline/<name>/` with:
 * - SKILL.md (generated from the skill's metadata + instructions)
 * - references/<path> (from the skill's `references` map)
 * - scripts/<path> (from the skill's `scripts` map)
 * - assets/<path> (from the skill's `assets` map)
 *
 * Keys containing `/` become nested directories.
 */

import { stringifyFrontmatter } from '@internal/core/frontmatter';

import type { SkillSource, SkillSourceEntry, SkillSourceStat } from '../workspace/skills/skill-source';
import type { InlineSkill, SkillFileLoader } from './types';

type FileContent = string | Uint8Array | SkillFileLoader<string | Uint8Array>;

interface SkillTree {
  /** File contents keyed by skill-relative path (e.g. `SKILL.md`, `references/a/b.md`) */
  files: Map<string, FileContent>;
  /** Skill-relative directory paths, including the skill root (`''`) */
  directories: Set<string>;
}

export class InlineSkillSource implements SkillSource {
  readonly #trees: Map<string, SkillTree>;
  readonly #createdAt = new Date();

  constructor(skills: InlineSkill[]) {
    this.#trees = new Map(skills.map(skill => [skill.name, this.#buildTree(skill)]));
  }

  /**
   * Build a synthetic SKILL.md from an inline skill's metadata and instructions.
   */
  #buildSkillMd(skill: InlineSkill): string {
    const frontmatter: Record<string, unknown> = {
      name: skill.name,
      description: skill.description,
    };
    if (skill.license) frontmatter.license = skill.license;
    if (skill.compatibility) frontmatter.compatibility = skill.compatibility;
    if (skill['user-invocable'] !== undefined) frontmatter['user-invocable'] = skill['user-invocable'];
    if (skill.metadata) frontmatter.metadata = skill.metadata;

    return stringifyFrontmatter(skill.instructions, frontmatter);
  }

  #buildTree(skill: InlineSkill): SkillTree {
    const files = new Map<string, FileContent>([['SKILL.md', this.#buildSkillMd(skill)]]);
    const directories = new Set<string>(['']);

    const subdirs: Array<[string, Record<string, FileContent> | undefined]> = [
      ['references', skill.__referenceContents],
      ['scripts', skill.__scriptContents],
      ['assets', skill.__assetContents],
    ];
    for (const [subdir, contents] of subdirs) {
      for (const [relativePath, content] of Object.entries(contents ?? {})) {
        const filePath = `${subdir}/${relativePath}`;
        files.set(filePath, content);
        const segments = filePath.split('/');
        for (let i = 1; i < segments.length; i++) {
          directories.add(segments.slice(0, i).join('/'));
        }
      }
    }

    return { files, directories };
  }

  /**
   * Resolve a path like `inline/<name>/references/file.md` to the skill's tree
   * and the skill-relative sub-path.
   */
  #resolve(inputPath: string): { name: string; tree: SkillTree; subPath: string } | null {
    const prefix = 'inline/';
    if (!inputPath.startsWith(prefix)) return null;

    const rest = inputPath.slice(prefix.length).replace(/\/+$/, '');
    const slashIdx = rest.indexOf('/');
    const name = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    const tree = this.#trees.get(name);
    if (!tree) return null;
    return { name, tree, subPath: slashIdx === -1 ? '' : rest.slice(slashIdx + 1) };
  }

  #enoent(path: string): Error {
    const error = new Error(`ENOENT: no such file or directory: ${path}`) as Error & { code: string };
    error.code = 'ENOENT';
    return error;
  }

  async exists(path: string): Promise<boolean> {
    const resolved = this.#resolve(path);
    if (!resolved) return false;
    return resolved.tree.files.has(resolved.subPath) || resolved.tree.directories.has(resolved.subPath);
  }

  async stat(path: string): Promise<SkillSourceStat> {
    const resolved = this.#resolve(path);
    if (!resolved) throw this.#enoent(path);

    const { name, tree, subPath } = resolved;
    const createdAt = this.#createdAt;
    const baseName = subPath === '' ? name : subPath.slice(subPath.lastIndexOf('/') + 1);

    if (tree.directories.has(subPath)) {
      return { name: baseName, type: 'directory', size: 0, createdAt, modifiedAt: createdAt };
    }

    const content = tree.files.get(subPath);
    if (content === undefined) throw this.#enoent(path);
    return {
      name: baseName,
      type: 'file',
      // A loader-backed file's size is unknown until it is read; stat never runs the loader.
      size:
        typeof content === 'function'
          ? 0
          : typeof content === 'string'
            ? Buffer.byteLength(content, 'utf-8')
            : content.byteLength,
      createdAt,
      modifiedAt: createdAt,
      ...(subPath === 'SKILL.md' ? { mimeType: 'text/markdown' } : {}),
    };
  }

  async readFile(path: string): Promise<string | Buffer> {
    const resolved = this.#resolve(path);
    const stored = resolved?.tree.files.get(resolved.subPath);
    if (stored === undefined) throw this.#enoent(path);
    const content = typeof stored === 'function' ? await this.#load(path, stored) : stored;
    return typeof content === 'string' ? content : Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  }

  /**
   * Whether reading this path runs a loader. Search indexing skips such files
   * so their loaders only run when the agent reads them.
   */
  isDeferred(path: string): boolean {
    const resolved = this.#resolve(path);
    return typeof resolved?.tree.files.get(resolved.subPath) === 'function';
  }

  async #load(path: string, loader: SkillFileLoader<string | Uint8Array>): Promise<string | Uint8Array> {
    let content: unknown;
    try {
      // Run inside the promise chain so a loader that throws synchronously rejects too.
      content = await Promise.resolve().then(loader);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to load skill file ${path}: ${message}`, { cause: error });
    }
    if (typeof content !== 'string' && !(content instanceof Uint8Array)) {
      throw new Error(
        `Skill file loader for ${path} returned ${content === null ? 'null' : typeof content}; expected string or Uint8Array`,
      );
    }
    return content;
  }

  async readdir(path: string): Promise<SkillSourceEntry[]> {
    const resolved = this.#resolve(path);
    if (!resolved || !resolved.tree.directories.has(resolved.subPath)) return [];

    const { tree, subPath } = resolved;
    const prefix = subPath === '' ? '' : `${subPath}/`;
    const entries = new Map<string, SkillSourceEntry>();

    for (const dir of tree.directories) {
      if (dir === '' || !dir.startsWith(prefix)) continue;
      const rest = dir.slice(prefix.length);
      if (rest.includes('/')) continue;
      entries.set(rest, { name: rest, type: 'directory' });
    }
    for (const filePath of tree.files.keys()) {
      if (!filePath.startsWith(prefix)) continue;
      const rest = filePath.slice(prefix.length);
      if (rest.includes('/')) continue;
      entries.set(rest, { name: rest, type: 'file' });
    }

    return [...entries.values()];
  }
}
