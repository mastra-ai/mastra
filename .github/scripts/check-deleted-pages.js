import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const matcherCache = new Map();
const BASE_REF = process.env.BASE_REF || 'origin/main';
const DOCS_DIR = 'docs/src/content';
const VERCEL_JSON_PATH = 'docs/vercel.json';

// Get list of deleted MDX files
export function getDeletedMdxFiles(baseRef = BASE_REF, execute = execFileSync) {
  try {
    const baseCommit = execute('git', ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`], {
      encoding: 'utf-8',
    }).trim();
    const diff = execute('git', ['diff', '--name-status', `${baseCommit}...HEAD`, '--', DOCS_DIR], {
      encoding: 'utf-8',
    });

    const deletedFiles = diff
      .split('\n')
      .filter(line => line.startsWith('D\t') && line.endsWith('.mdx'))
      .map(line => line.replace('D\t', '').trim())
      .filter(file => file.length > 0);

    return deletedFiles;
  } catch (error) {
    console.error('Error getting deleted files:', error.message);
    return [];
  }
}

// Check whether a deleted page was marked as a draft in the base revision.
export function isDraftAtBase(filePath, baseRef = BASE_REF, execute = execFileSync) {
  try {
    const content = execute('git', ['show', `${baseRef}:${filePath}`], { encoding: 'utf-8' });
    const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    return frontmatter !== null && /^draft:\s*true\s*$/m.test(frontmatter[1]);
  } catch {
    return false;
  }
}

// Convert file path to URL path
function filePathToUrlPath(filePath) {
  // Remove docs/src/content/en/ prefix and .mdx suffix
  let urlPath = filePath.replace(/^docs\/src\/content\/en\//, '').replace(/\.mdx$/, '');

  // Handle index files (they should redirect to parent directory)
  if (urlPath.endsWith('/index')) {
    urlPath = urlPath.replace(/\/index$/, '');
  }

  // Add leading slash
  urlPath = '/' + urlPath;

  return urlPath;
}

// URLs still served by pages generated at build time, so their old source files may be deleted without redirects.
// The Gateway API reference is generated from the Gateway OpenAPI spec; `slug` frontmatter keeps the old URLs.
export async function getGeneratedUrlPaths() {
  const { GATEWAY_API_PAGES } = await import('../../docs/scripts/gateway-api/pages.ts');
  const { PAGES_DIR } = await import('../../docs/scripts/gateway-api/constants.ts');
  const base = PAGES_DIR.replace(/^src\/content\/en\//, '');
  return new Set(Object.values(GATEWAY_API_PAGES).map(({ slug }) => `/${base}/${slug}`));
}

// Load redirects from vercel.json
function getExistingRedirects() {
  try {
    const vercelJson = JSON.parse(fs.readFileSync(VERCEL_JSON_PATH, 'utf-8'));
    return vercelJson.redirects || [];
  } catch (error) {
    console.error('Error reading vercel.json:', error.message);
    return [];
  }
}

// Strip locale pattern from source for matching
function stripLocalePattern(source) {
  // Strip /:path(ja)? or /:locale(ja)? pattern from the beginning
  return source.replace(/^\/:[^/]+\([^)]+\)\?/, '');
}

// Convert path pattern to regex (handles :param, :param*, :param+, :param?)
function patternToRegex(pattern) {
  // First, escape standard special regex characters in the original pattern
  // This escapes literals like dots in '/api.v1/:id' before processing :id
  // We need to escape: . ^ $ { } | [ ] \ ( )
  // But NOT: : * ? + which we use for parameter operators
  let regexStr = pattern.replace(/[.^${}()|\[\]\\]/g, '\\$&');

  // Then escape *, ?, + only when they are literal (not part of :param operators)
  // Use negative lookbehind to ensure they're not preceded by a word char
  // This way ':param*' keeps the operator while literal '*' gets escaped
  regexStr = regexStr.replace(/(?<!\w)([?*+])/g, '\\$1');

  // Then convert path-to-regexp patterns to regex patterns
  // These replacements work on the escaped string, converting :param patterns
  regexStr = regexStr
    // Replace :param* with catch-all (.*)
    .replace(/:(\w+)\*/g, '(?<$1>.*)')
    // Replace :param+ with one or more segments ([^/]+(?:/[^/]+)*)
    .replace(/:(\w+)\+/g, '(?<$1>[^/]+(?:/[^/]+)*)')
    // Replace :param? with optional segment ([^/]*)
    .replace(/:(\w+)\?/g, '(?<$1>[^/]*)')
    // Replace :param with single segment ([^/]+)
    .replace(/:(\w+)/g, '(?<$1>[^/]+)');

  return new RegExp(`^${regexStr}$`);
}

// Check if a URL has a redirect
function hasRedirect(urlPath, redirects) {
  return redirects.some(({ source }) => {
    // Strip locale pattern for comparison
    const cleanSource = stripLocalePattern(source);

    // Exact match
    if (cleanSource === urlPath) {
      return true;
    }

    // Pattern match using regex
    try {
      if (!matcherCache.has(cleanSource)) {
        matcherCache.set(cleanSource, patternToRegex(cleanSource));
      }
      const regex = matcherCache.get(cleanSource);
      return regex.test(urlPath);
    } catch {
      return false;
    }
  });
}

// Main function
async function main() {
  console.log('🔍 Checking for removed pages without redirects...\n');

  const deletedFiles = getDeletedMdxFiles();

  if (deletedFiles.length === 0) {
    console.log('✅ No MDX files were deleted in this PR.');
    process.exit(0);
  }

  console.log(`Found ${deletedFiles.length} deleted MDX file(s):\n`);
  deletedFiles.forEach(file => console.log(`  - ${file}`));
  console.log('');

  const redirects = getExistingRedirects();
  console.log(`Found ${redirects.length} redirects in vercel.json\n`);

  const generatedUrlPaths = await getGeneratedUrlPaths();
  const missingRedirects = [];

  for (const filePath of deletedFiles) {
    const urlPath = filePathToUrlPath(filePath);

    if (isDraftAtBase(filePath)) {
      console.log(`  ${urlPath} was a draft page`);
      continue;
    }

    if (generatedUrlPaths.has(urlPath)) {
      console.log(`  ${urlPath} is still served by a generated page`);
      continue;
    }

    if (!hasRedirect(urlPath, redirects)) {
      missingRedirects.push({ filePath, urlPath });
    }
  }

  if (missingRedirects.length === 0) {
    console.log('✅ All deleted pages have redirects!');
    process.exit(0);
  }

  console.log('❌ Missing redirects for the following pages:\n');
  missingRedirects.forEach(({ filePath, urlPath }) => {
    console.log(`  File: ${filePath}`);
    console.log(`  URL:  ${urlPath}`);
    console.log('');
  });

  console.log('Please add redirects for these pages to docs/vercel.json\n');

  // Save missing redirects for GitHub Action to use
  const output = missingRedirects.map(m => m.urlPath);
  fs.writeFileSync('/tmp/missing-redirects.json', JSON.stringify(output, null, 2));

  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
