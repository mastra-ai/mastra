/**
 * Shared skills.sh helpers
 *
 * Pure proxy + safety logic for talking to the skills.sh API. Used by:
 *   - Workspace skills.sh routes (filesystem-only install).
 *   - Builder registry routes (stored-skill install with optional workspace
 *     materialization).
 *
 * No workspace or stored-skill concepts leak into this module. Path resolution,
 * filesystem writes, and DB writes happen in the callers.
 */

import { HTTPException } from '../http-exception';

// =============================================================================
// Constants
// =============================================================================

/** Upstream skills.sh API base URL. */
export const SKILLS_SH_API_URL = 'https://skills.sh';

/**
 * Directory path for skills installed via skills.sh, relative to the workspace
 * filesystem root (or to a CompositeFilesystem mount). Matches the convention
 * shared with Claude Code and other agent runtimes.
 */
export const SKILLS_SH_DIR = '.agents/skills';

const SEARCH_TIMEOUT_MS = 10_000;
const PREVIEW_TIMEOUT_MS = 10_000;
const FILE_FETCH_TIMEOUT_MS = 30_000;

/** The popular list regularly takes 7-8 seconds to respond. */
const POPULAR_TIMEOUT_MS = 30_000;

/** Fixed page size of the skills.sh popular list. */
const POPULAR_PAGE_SIZE = 200;

// =============================================================================
// Types
// =============================================================================

/** Single skill summary returned by search/popular endpoints. */
export interface SkillsShSkillSummary {
  id: string;
  name: string;
  installs: number;
  topSource: string;
}

export interface SkillsShSearchResult {
  query: string;
  searchType: 'query';
  skills: SkillsShSkillSummary[];
  count: number;
}

export interface SkillsShPopularResult {
  skills: SkillsShSkillSummary[];
  count: number;
  limit: number;
  offset: number;
}

/** A single skill file. */
export interface SkillFileEntry {
  path: string;
  content: string;
}

/** All files of a skill. */
export interface SkillFilesResponse {
  skillId: string;
  owner: string;
  repo: string;
  files: SkillFileEntry[];
}

// =============================================================================
// Safety validators
// =============================================================================

/**
 * Validate skill name to prevent path traversal attacks. Only allows
 * alphanumeric characters, hyphens, and underscores; must start with an
 * alphanumeric character.
 *
 * Throws an HTTP 400 on invalid input. Returns the validated name on success
 * so it can be used inline.
 */
const SKILL_NAME_REGEX = /^[a-z0-9][a-z0-9-_]*$/i;

export function assertSafeSkillName(name: string): string {
  if (!SKILL_NAME_REGEX.test(name)) {
    throw new HTTPException(400, {
      message: `Invalid skill name "${name}". Names must start with alphanumeric and contain only letters, numbers, hyphens, and underscores.`,
    });
  }
  return name;
}

/**
 * Validate that a file path is safe (no traversal, no absolute paths).
 * Prevents malicious API responses from writing files outside the skill
 * directory.
 */
export function assertSafeFilePath(filePath: string): string {
  if (filePath.startsWith('/') || filePath.startsWith('\\') || /^[a-zA-Z]:/.test(filePath)) {
    throw new HTTPException(400, {
      message: `Invalid file path "${filePath}". Absolute paths are not allowed.`,
    });
  }
  // Normalize backslashes to forward slashes so Windows-style traversal
  // (e.g. "..\\..\\etc\\passwd") cannot bypass the segment check below.
  const segments = filePath.split(/[\\/]/);
  for (const segment of segments) {
    if (segment === '..' || segment === '.') {
      throw new HTTPException(400, {
        message: `Invalid file path "${filePath}". Path traversal is not allowed.`,
      });
    }
  }
  return filePath;
}

// =============================================================================
// API calls
// =============================================================================

interface UpstreamSkill {
  skillId: string;
  name: string;
  installs: number;
  source: string;
}

/**
 * GET a skills.sh endpoint as JSON. Returns null on 404. Throws HTTPException
 * 504 on timeout, and 502 when skills.sh is unreachable or returns an error.
 */
async function fetchSkillsShJson<T>(path: string, timeoutMs: number): Promise<T | null> {
  const signal = AbortSignal.timeout(timeoutMs);

  try {
    const response = await fetch(`${SKILLS_SH_API_URL}${path}`, { signal });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new HTTPException(502, {
        message: `Skills API error: ${response.status} ${response.statusText}`,
      });
    }
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    if (signal.aborted) {
      throw new HTTPException(504, { message: `Skills API timed out after ${timeoutMs / 1000}s`, cause: error });
    }
    throw new HTTPException(502, {
      message: `Skills API request failed: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    });
  }
}

function notFound(): never {
  throw new HTTPException(502, { message: 'Skills API error: 404 Not Found' });
}

function toSkillSummary(skill: UpstreamSkill): SkillsShSkillSummary {
  // Clients install, preview and link by `name`, so it must be the slug. The display name can hold
  // colons or spaces, and a few slugs still hold the colon that skills.sh also accepts without.
  const slug = skill.skillId.replaceAll(':', '');
  return { id: slug, name: slug, installs: skill.installs, topSource: skill.source };
}

/** Search skills.sh by query string. Throws HTTPException on upstream failure. */
export async function searchSkillsSh({ q, limit }: { q: string; limit: number }): Promise<SkillsShSearchResult> {
  // skills.sh rejects queries shorter than two characters.
  if (q.trim().length < 2) {
    return { query: q, searchType: 'query', skills: [], count: 0 };
  }

  const data =
    (await fetchSkillsShJson<{ skills: UpstreamSkill[]; count: number }>(
      `/api/search?q=${encodeURIComponent(q)}&limit=${limit}`,
      SEARCH_TIMEOUT_MS,
    )) ?? notFound();

  return { query: q, searchType: 'query', skills: data.skills.map(toSkillSummary), count: data.count };
}

/** Fetch the popular skills list from skills.sh, at most 200 per call. */
export async function getPopularSkillsSh({
  limit,
  offset,
}: {
  limit: number;
  offset: number;
}): Promise<SkillsShPopularResult> {
  const fetchPage = async (page: number) =>
    (await fetchSkillsShJson<{ skills: UpstreamSkill[]; total: number; hasMore: boolean }>(
      `/api/skills/all-time/${page}`,
      POPULAR_TIMEOUT_MS,
    )) ?? notFound();

  const firstPage = Math.floor(offset / POPULAR_PAGE_SIZE);
  const start = offset % POPULAR_PAGE_SIZE;
  const end = start + Math.min(limit, POPULAR_PAGE_SIZE);

  const data = await fetchPage(firstPage);
  const skills = [...data.skills];
  if (end > POPULAR_PAGE_SIZE && data.hasMore) {
    skills.push(...(await fetchPage(firstPage + 1)).skills);
  }

  return { skills: skills.slice(start, end).map(toSkillSummary), count: data.total, limit, offset };
}

/**
 * Fetch the SKILL.md content for a single skill, without its frontmatter.
 * Throws HTTPException(404) when the skill doesn't exist or has no content.
 */
export async function previewSkillsSh({
  owner,
  repo,
  skillName,
}: {
  owner: string;
  repo: string;
  skillName: string;
}): Promise<{ content: string }> {
  const result = await downloadSkill(owner, repo, skillName, PREVIEW_TIMEOUT_MS);
  if (!result) {
    throw new HTTPException(404, {
      message: `Could not find skill "${skillName}" for ${owner}/${repo}`,
    });
  }

  const raw = result.files.find(file => file.path === 'SKILL.md')?.content ?? '';
  const content = raw.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '').trim() || raw;
  if (!content) {
    throw new HTTPException(404, {
      message: `No content available for skill "${skillName}"`,
    });
  }

  return { content };
}

/**
 * Fetch all files of a skill. Returns null when the skill doesn't exist (404).
 * Throws on other upstream errors. Caller is responsible for validating each
 * returned file path with `assertSafeFilePath` before writing to disk.
 */
export async function fetchSkillFiles(
  owner: string,
  repo: string,
  skillName: string,
): Promise<SkillFilesResponse | null> {
  return downloadSkill(owner, repo, skillName, FILE_FETCH_TIMEOUT_MS);
}

async function downloadSkill(
  owner: string,
  repo: string,
  skillName: string,
  timeoutMs: number,
): Promise<SkillFilesResponse | null> {
  const data = await fetchSkillsShJson<{ files: Array<{ path: string; contents: string }> }>(
    `/api/download/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(skillName)}`,
    timeoutMs,
  );
  if (!data) return null;

  return {
    skillId: skillName,
    owner,
    repo,
    files: data.files.map(file => ({ path: file.path, content: file.contents })),
  };
}
