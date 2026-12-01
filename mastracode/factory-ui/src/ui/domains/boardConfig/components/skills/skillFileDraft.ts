/** One of a created skill's files, as the editor holds it while its path may still be changing. */
export interface SkillFile {
  path: string;
  content: string;
}

const SKILL_FILE_FOLDERS = ['references', 'scripts', 'assets'];
// The server's limits (`mastracode/factory/src/routes/contracts.ts`).
export const MAX_SKILL_FILES = 50;
export const MAX_SKILL_FILES_LENGTH = 1_000_000;
export const MAX_SKILL_FILE_PATH_LENGTH = 512;
export const MAX_SKILL_FILE_LENGTH = 200_000;

export function skillFileList(files: Record<string, string> | undefined): SkillFile[] {
  return Object.entries(files ?? {})
    .map(([path, content]) => ({ path, content }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function skillFileRecord(files: SkillFile[]): Record<string, string> {
  return Object.fromEntries(files.map(file => [file.path, file.content]));
}

export function sameSkillFiles(a: SkillFile[], b: SkillFile[]): boolean {
  return a.length === b.length && a.every((file, i) => file.path === b[i].path && file.content === b[i].content);
}

/** A path for a new file that none of `files` uses yet. */
export function newSkillFilePath(files: SkillFile[]): string {
  const taken = new Set(files.map(file => file.path));
  for (let n = 1; ; n++) {
    const path = `references/notes${n === 1 ? '' : `-${n}`}.md`;
    if (!taken.has(path)) return path;
  }
}

/** Why the server would refuse these files, mirroring its rules, or undefined when it would take them. */
export function skillFilesProblem(files: SkillFile[]): string | undefined {
  if (files.length > MAX_SKILL_FILES) {
    return `A skill can have up to ${MAX_SKILL_FILES} files. Remove ${files.length - MAX_SKILL_FILES} to save.`;
  }
  const length = files.reduce((total, file) => total + file.content.length, 0);
  if (length > MAX_SKILL_FILES_LENGTH) {
    return `Files can hold up to ${MAX_SKILL_FILES_LENGTH.toLocaleString('en-US')} characters together. Shorten them by ${(length - MAX_SKILL_FILES_LENGTH).toLocaleString('en-US')}.`;
  }
  for (const { path, content } of files) {
    if (path.length > MAX_SKILL_FILE_PATH_LENGTH) {
      return `"${path.slice(0, 40)}…" is longer than ${MAX_SKILL_FILE_PATH_LENGTH} characters.`;
    }
    if (content.length > MAX_SKILL_FILE_LENGTH) {
      return `"${path}" can hold up to ${MAX_SKILL_FILE_LENGTH.toLocaleString('en-US')} characters.`;
    }
    const [folder, ...rest] = path.split('/');
    const valid =
      SKILL_FILE_FOLDERS.includes(folder) &&
      rest.length > 0 &&
      rest.every(segment => segment !== '' && segment !== '.' && segment !== '..' && !segment.includes('\\'));
    if (!valid) return `Put "${path}" inside references/, scripts/, or assets/, such as references/notes.md.`;
    if (files.filter(file => file.path === path).length > 1) return `Two files are named "${path}".`;
    if (files.some(other => other.path.startsWith(`${path}/`))) return `"${path}" can't be both a file and a folder.`;
  }
  return undefined;
}

/** Why a file can't be saved next to the read-only files the skill keeps from its original, if it can't. */
export function readOnlyFileProblem(files: SkillFile[], readOnlyPaths: readonly string[]): string | undefined {
  for (const { path } of files) {
    const other = readOnlyPaths.find(
      kept => kept === path || kept.startsWith(`${path}/`) || path.startsWith(`${kept}/`),
    );
    if (other !== undefined) return `"${path}" clashes with "${other}", which can't be edited here.`;
  }
  return undefined;
}
