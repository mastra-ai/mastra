/**
 * Read-only catalog of the Factory skills.
 *
 * Lists every skill the Factory skill mount serves — the built-in skills the
 * pipeline invokes at each stage (triage, plan, review, …) and the app's own
 * skills from `MastraFactory({ skills })` or its `factory-skills/` folder. It
 * reads them through the same `FactorySkillSource` sessions use, so the
 * settings UI shows exactly what each skill instructs the agent to do — and
 * whether the runtime can load it.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { InlineSkill } from '@mastra/core/skills';
import { validateSkillContent } from '@mastra/core/skills';
import type { SkillSource } from '@mastra/core/workspace';

import type { ProjectSkillNames } from '../boards/project-boards.js';
import {
  MAX_SKILL_FILES,
  MAX_SKILL_FILES_LENGTH,
  MAX_SKILL_OVERRIDE_LENGTH,
  skillFilePathSchema,
} from '../routes/contracts.js';
import type { StoredBoardScope } from '../storage/domains/boards/base.js';
import type { SkillOverrideRecord, SkillOverridesStorage } from '../storage/domains/skill-overrides/base.js';
import {
  FACTORY_SKILL_NAMES,
  FACTORY_SKILLS_MOUNT,
  FactorySkillSource,
  resolveLocalFactorySkillsPath,
} from '../workspace.js';

/** Where a skill comes from: shipped with Factory, the app's `factory-skills/` folder, or `MastraFactory({ skills })`. */
export type FactorySkillOrigin = 'bundled' | 'folder' | 'code';

/** Where a listed skill comes from: an original's origin, or `project` for a skill the project created. */
export type FactorySkillCatalogOrigin = FactorySkillOrigin | 'project';

export interface FactorySkillInfo {
  name: string;
  description: string;
  /** SKILL.md body with the frontmatter block removed. */
  content: string;
  /** Frontmatter fields besides `name` and `description` (license, user-invocable, …), so an editor can keep them. */
  frontmatter?: Record<string, unknown>;
  origin: FactorySkillCatalogOrigin;
  /** True for the skills Factory ships, including when the app overrides one. */
  builtIn: boolean;
  /** Set when the SKILL.md fails the runtime's parsing/validation, so the agent will not be able to load it. */
  error?: string;
  /** Set when the project has an edited copy; `description` and `content` then come from the edit. */
  edited?: { updatedBy: string; updatedAt: string };
  /** Set for a skill the project created (`origin: 'project'`): who saved it last, and when. */
  created?: { updatedBy: string; updatedAt: string };
  /** The skill's text files besides SKILL.md, by skill-relative path (`references/…`, `scripts/…`, `assets/…`). */
  files?: Record<string, string>;
  /**
   * Files agents can read but the project can't edit, by skill-relative path, with their size in bytes: binary
   * files, files outside `references/`, `scripts/`, and `assets/`, and files too long to edit.
   */
  readOnlyFiles?: Record<string, number>;
  /**
   * True when the project's edit has its own copy of the files, so changes to the original's files don't show up
   * until the edit is reverted.
   */
  ownFiles?: boolean;
  /** True when the code, folder, or bundled SKILL.md changed since the project's edit was made. */
  originalChanged?: boolean;
}

/** The SKILL.md a skill resolves to without any project edit, and where it came from. */
export interface FactorySkillOriginal {
  raw: string;
  origin: FactorySkillOrigin;
  /** Text files besides SKILL.md the project can edit, by skill-relative path. */
  files: Record<string, string>;
  /** Files the project can only read, by skill-relative path, with their size in bytes. */
  readOnlyFiles: Record<string, number>;
}

/** Text when the bytes decode as UTF-8 without NUL bytes, else `null`. */
function asText(content: string | Buffer): string | null {
  if (typeof content === 'string') return content;
  if (content.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    return null;
  }
}

/** As deep as the runtime looks for a skill's files. */
const MAX_SKILL_FILE_DEPTH = 20;

/**
 * Reads every file of a skill folder besides SKILL.md: the text files the project can edit, and the size of the
 * rest. Only files the edit API accepts are read in full, and only as many as one save can hold, in path order; the
 * others are read-only. A file or folder that can't be read is left out, as it is for agents.
 */
async function readSkillFiles(
  source: SkillSource,
  skillDir: string,
): Promise<Pick<FactorySkillOriginal, 'files' | 'readOnlyFiles'>> {
  const texts: Record<string, string> = {};
  const readOnlyFiles: Record<string, number> = {};
  const readFile = async (filePath: string): Promise<void> => {
    const fullPath = join(skillDir, filePath);
    const { size } = await source.stat(fullPath);
    // A UTF-8 file has at least one byte per character, so only files that could fit an edit are read.
    if (skillFilePathSchema.safeParse(filePath).success && size <= MAX_SKILL_OVERRIDE_LENGTH * 4) {
      const content = await source.readFile(fullPath);
      const text = asText(content);
      if (text !== null && text.length <= MAX_SKILL_OVERRIDE_LENGTH) {
        texts[filePath] = text;
        return;
      }
    }
    readOnlyFiles[filePath] = size;
  };
  const walk = async (inner: string, depth: number): Promise<void> => {
    if (depth > MAX_SKILL_FILE_DEPTH) return;
    let entries;
    try {
      entries = await source.readdir(join(skillDir, inner));
    } catch {
      return;
    }
    for (const entry of entries) {
      const filePath = inner === '' ? entry.name : `${inner}/${entry.name}`;
      if (entry.type === 'directory') await walk(filePath, depth + 1);
      else if (filePath !== 'SKILL.md') await readFile(filePath).catch(() => {});
    }
  };
  await walk('', 0);
  const files: Record<string, string> = {};
  let count = 0;
  let length = 0;
  for (const filePath of Object.keys(texts).sort()) {
    const text = texts[filePath]!;
    if (count < MAX_SKILL_FILES && length + text.length <= MAX_SKILL_FILES_LENGTH) {
      files[filePath] = text;
      count += 1;
      length += text.length;
    } else {
      readOnlyFiles[filePath] = Buffer.byteLength(text);
    }
  }
  return { files, readOnlyFiles };
}

/** Fingerprint of an original SKILL.md, stored with an edit so the catalog can tell when the original moved on. */
export function hashSkillContent(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function parseSkillMarkdown(
  name: string,
  raw: string,
): Pick<FactorySkillInfo, 'description' | 'content' | 'frontmatter' | 'error'> {
  // Use the same parser and validation the runtime applies when loading skills,
  // so the catalog never shows a skill as healthy that the agent will drop.
  const result = validateSkillContent({ content: raw, directoryName: name });
  const description = typeof result.metadata?.description === 'string' ? result.metadata.description : '';
  const content = result.instructions ?? stripFrontmatter(raw);
  const extra = Object.entries(result.metadata ?? {}).filter(
    ([key, value]) => key !== 'name' && key !== 'description' && value !== undefined,
  );
  const frontmatter = extra.length > 0 ? { frontmatter: Object.fromEntries(extra) } : {};
  if (!result.valid) return { description, content, ...frontmatter, error: result.errors.join('\n') };
  return { description, content, ...frontmatter };
}

/** Best-effort body extraction when the frontmatter cannot be parsed, so users can still read the file they need to fix. */
function stripFrontmatter(raw: string): string {
  const match = raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  return (match ? raw.slice(match[0].length) : raw).trim();
}

const NO_REPOSITORY_SKILLS: SkillSource = {
  exists: async () => false,
  stat: async path => {
    throw new Error(`ENOENT: no such file or directory, '${path}'`);
  },
  readFile: async path => {
    throw new Error(`ENOENT: no such file or directory, '${path}'`);
  },
  readdir: async () => [],
};

/**
 * Read the original SKILL.md of every skill the Factory skill mount serves,
 * keyed by name. Code skills win over folder skills, which win over bundled
 * skills of the same name.
 */
export async function readFactorySkillOriginals(
  codeSkills: readonly InlineSkill[] = [],
): Promise<Map<string, FactorySkillOriginal>> {
  const localRoot = resolveLocalFactorySkillsPath();
  const source = new FactorySkillSource(NO_REPOSITORY_SKILLS, [], localRoot, async () => true, codeSkills);
  const codeNames = new Set(codeSkills.map(skill => skill.name));
  const entries = (await source.readdir(FACTORY_SKILLS_MOUNT)).filter(entry => entry.type === 'directory');
  const originals = new Map<string, FactorySkillOriginal>();
  for (const name of entries.map(entry => entry.name).sort()) {
    let raw: string;
    try {
      raw = String(await source.readFile(join(FACTORY_SKILLS_MOUNT, name, 'SKILL.md')));
    } catch {
      continue;
    }
    const origin: FactorySkillOrigin = codeNames.has(name)
      ? 'code'
      : localRoot && existsSync(join(localRoot, name, 'SKILL.md'))
        ? 'folder'
        : 'bundled';
    originals.set(name, { raw, origin, ...(await readSkillFiles(source, join(FACTORY_SKILLS_MOUNT, name))) });
  }
  return originals;
}

/** The catalog entry of a skill the project created, from its stored row. */
export function createdSkillInfo(created: SkillOverrideRecord): FactorySkillInfo {
  return {
    name: created.skillName,
    ...parseSkillMarkdown(created.skillName, created.content),
    origin: 'project',
    builtIn: false,
    created: { updatedBy: created.updatedBy, updatedAt: created.updatedAt.toISOString() },
    files: Object.fromEntries(
      Object.entries(created.files ?? {}).filter((entry): entry is [string, string] => entry[1] !== null),
    ),
  };
}

/** The catalog entry of a code, folder, or bundled skill, showing the project's `edit` of it when it has one. */
export function originalSkillInfo(
  name: string,
  original: FactorySkillOriginal,
  edit?: SkillOverrideRecord,
): FactorySkillInfo {
  const { raw, origin } = original;
  const builtIn = FACTORY_SKILL_NAMES.has(name);
  if (!edit) return { name, ...parseSkillMarkdown(name, raw), origin, builtIn, ...originalFiles(original) };
  return {
    name,
    ...parseSkillMarkdown(name, edit.content),
    origin,
    builtIn,
    ...(edit.kind === 'edit' && edit.files ? editFiles(edit.files, original) : originalFiles(original)),
    edited: { updatedBy: edit.updatedBy, updatedAt: edit.updatedAt.toISOString() },
    originalChanged: hashSkillContent(raw) !== edit.baseHash,
  };
}

function originalFiles({
  files,
  readOnlyFiles,
}: FactorySkillOriginal): Pick<FactorySkillInfo, 'files' | 'readOnlyFiles'> {
  return { files, ...(Object.keys(readOnlyFiles).length > 0 ? { readOnlyFiles } : {}) };
}

/** An edit's own copy of the files; a file it keeps from the original is listed read-only while the original has it. */
function editFiles(
  own: NonNullable<SkillOverrideRecord['files']>,
  original: FactorySkillOriginal,
): Pick<FactorySkillInfo, 'files' | 'readOnlyFiles' | 'ownFiles'> {
  const files: Record<string, string> = {};
  const readOnlyFiles: Record<string, number> = {};
  for (const [filePath, content] of Object.entries(own)) {
    if (content !== null) files[filePath] = content;
    else if (Object.hasOwn(original.readOnlyFiles, filePath)) {
      readOnlyFiles[filePath] = original.readOnlyFiles[filePath]!;
    } else if (Object.hasOwn(original.files, filePath)) {
      readOnlyFiles[filePath] = Buffer.byteLength(original.files[filePath]!);
    }
  }
  return { files, ...(Object.keys(readOnlyFiles).length > 0 ? { readOnlyFiles } : {}), ownFiles: true };
}

/**
 * List the skills the Factory skill mount serves, sorted by name. With a
 * project's `overrides`, edited skills show the edited text, who edited them,
 * and whether the original changed since, and the project's created skills
 * are listed with origin `project`. Edits of skills that no longer exist are
 * not listed, matching what sessions load. A created skill whose name an app
 * skill later takes is listed as that skill's edit.
 */
export async function listFactorySkills(
  codeSkills: readonly InlineSkill[] = [],
  overrides: readonly SkillOverrideRecord[] = [],
): Promise<FactorySkillInfo[]> {
  const edits = new Map(overrides.map(override => [override.skillName, override]));
  const originals = await readFactorySkillOriginals(codeSkills);
  const created = overrides.filter(override => override.kind === 'created' && !originals.has(override.skillName));
  return [
    ...created.map(createdSkillInfo),
    ...[...originals].map(([name, original]) => originalSkillInfo(name, original, edits.get(name))),
  ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Reads the skills each project created, for its boards' runners. A created skill an app skill later
 * shadows still counts: a runner naming it finds the app's skill.
 */
export function projectSkillNamesOf(
  storage: Pick<SkillOverridesStorage, 'ensureReady' | 'revision' | 'list'>,
): ProjectSkillNames {
  const projectScope = (scope: StoredBoardScope) => ({ orgId: scope.orgId, projectId: scope.factoryProjectId });
  return {
    revision: async scope => {
      await storage.ensureReady();
      return storage.revision(projectScope(scope));
    },
    names: async scope => {
      await storage.ensureReady();
      const overrides = await storage.list(projectScope(scope));
      return new Set(overrides.filter(override => override.kind === 'created').map(override => override.skillName));
    },
  };
}
