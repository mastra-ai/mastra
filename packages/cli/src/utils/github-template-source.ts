export interface GitHubTemplateSource {
  owner: string;
  repo: string;
  path?: string;
  ref?: string;
}

export type ParsedTemplateInput = { kind: 'github'; source: GitHubTemplateSource } | { kind: 'catalog'; name: string };

const INVALID_URL_MESSAGE =
  'Invalid GitHub repository URL. Use https://github.com/<owner>/<repository> or <owner>/<repository>[/<path>][#<ref>].';

const OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const NAME_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * Turns a `--template` value into either a GitHub source or a catalog name.
 * Throws a user-facing error for anything that must not reach degit, git, or the network.
 */
export function parseTemplateInput(value: string): ParsedTemplateInput {
  if (value.includes('://') || value.startsWith('github.com/')) {
    return { kind: 'github', source: parseGitHubUrl(value) };
  }

  let degitSource = value;
  const prefix = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(value);
  if (prefix) {
    if (prefix[1] !== 'github') {
      throw new Error(`Invalid template source "${value}": only GitHub template sources are supported.`);
    }
    degitSource = value.slice(prefix[0].length);
  } else if (!value.includes('/')) {
    return { kind: 'catalog', name: value };
  }

  return { kind: 'github', source: parseDegitSource(value, degitSource) };
}

export function toDegitSource(source: GitHubTemplateSource): string {
  const base = source.path ? `${source.owner}/${source.repo}/${source.path}` : `${source.owner}/${source.repo}`;
  return source.ref ? `${base}#${source.ref}` : base;
}

export function toRepositoryUrl(source: GitHubTemplateSource): string {
  return `https://github.com/${source.owner}/${source.repo}`;
}

function parseGitHubUrl(value: string): GitHubTemplateSource {
  let url: URL;
  try {
    url = new URL(value.startsWith('github.com/') ? `https://${value}` : value);
  } catch {
    throw new Error(INVALID_URL_MESSAGE);
  }

  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'github.com' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(INVALID_URL_MESSAGE);
  }

  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length === 2) {
    return validateSource(value, { owner: parts[0]!, repo: parts[1]!.replace(/\.git$/, '') });
  }

  if (parts.length >= 4 && parts[2] === 'tree') {
    const [owner, repo, , ref, ...pathSegments] = parts;
    const suggestion = toDegitSource({
      owner: owner!,
      repo: repo!,
      ref,
      path: pathSegments.length ? pathSegments.join('/') : undefined,
    });
    throw new Error(`GitHub folder URLs are not supported. Use ${suggestion} instead.`);
  }

  throw new Error(INVALID_URL_MESSAGE);
}

function parseDegitSource(original: string, value: string): GitHubTemplateSource {
  const hashIndex = value.indexOf('#');
  // Allow one trailing slash, e.g. a folder path copied from a browser.
  const pathPart = (hashIndex === -1 ? value : value.slice(0, hashIndex)).replace(/\/$/, '');
  const ref = hashIndex === -1 ? undefined : value.slice(hashIndex + 1);
  const [owner = '', repo = '', ...pathSegments] = pathPart.split('/');

  if (ref !== undefined && ref === '') {
    throw new Error(`Invalid template source "${original}": the ref after "#" is empty.`);
  }

  return validateSource(original, {
    owner,
    repo: repo.replace(/\.git$/, ''),
    path: pathSegments.length ? pathSegments.join('/') : undefined,
    ref,
  });
}

function validateSource(original: string, source: GitHubTemplateSource): GitHubTemplateSource {
  const fail = (reason: string): never => {
    throw new Error(`Invalid template source "${original}": ${reason}`);
  };

  checkSegment(source.owner, 'owner', OWNER_PATTERN, fail);
  checkSegment(source.repo, 'repository', NAME_PATTERN, fail);
  if (source.path !== undefined) {
    for (const segment of source.path.split('/')) checkSegment(segment, 'path segment', NAME_PATTERN, fail);
  }
  if (source.ref !== undefined) {
    if (source.ref.includes('..') || source.ref.endsWith('.lock')) fail(`ref "${source.ref}" is not allowed.`);
    for (const segment of source.ref.split('/')) checkSegment(segment, 'ref segment', NAME_PATTERN, fail);
  }

  return source;
}

function checkSegment(segment: string, label: string, pattern: RegExp, fail: (reason: string) => never) {
  if (segment === '') fail(`${label} is empty.`);
  if (segment === '.' || segment === '..') fail(`${label} "${segment}" is not allowed.`);
  if (segment.startsWith('-')) fail(`${label} "${segment}" must not start with "-".`);
  if (!pattern.test(segment)) fail(`${label} "${segment}" contains unsupported characters.`);
}
