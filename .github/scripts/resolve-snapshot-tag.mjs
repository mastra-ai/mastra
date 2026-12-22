#!/usr/bin/env node

// Resolves and validates the dist-tag for a snapshot or playground-snapshot
// publish. Uses the caller's requested tag if given, otherwise slugifies the
// branch name.
//
// Usage:
//   node .github/scripts/resolve-snapshot-tag.mjs [--requested <tag>] [--branch <ref>]
//
// Falls back to REQUESTED_TAG and GITHUB_REF_NAME from the environment when
// flags are omitted. Prints the resolved tag to stdout on success, or a GitHub
// Actions ::error:: annotation to stderr and exits 1 on failure.

import { fileURLToPath } from 'node:url';

const TAG_PATTERN = /^[a-zA-Z][a-zA-Z0-9-]*$/;
const RESERVED_TAGS = /^(latest|next|alpha|beta|rc|stable)$/i;
// npm refuses tags that parse as a SemVer range; with only letters, digits,
// and hyphens, that's v*<number>, v*x, and v*X (e.g. v1, vvx, x, X).
const SEMVER_RANGE_TAG = /^v*(?:[xX]|0|[1-9][0-9]*)$/;

// Latin letters that NFKD does not decompose into ASCII base letters,
// matching glibc's `iconv -t ascii//TRANSLIT` output used previously.
const LATIN_TRANSLITERATIONS = {
  ß: 'ss',
  ẞ: 'ss',
  æ: 'ae',
  Æ: 'ae',
  œ: 'oe',
  Œ: 'oe',
  ø: 'o',
  Ø: 'o',
  ł: 'l',
  Ł: 'l',
  đ: 'd',
  Đ: 'd',
  ð: 'd',
  Ð: 'd',
  þ: 'th',
  Þ: 'th',
};
const LATIN_TRANSLIT_RE = new RegExp(`[${Object.keys(LATIN_TRANSLITERATIONS).join('')}]`, 'g');

export function slugifyBranch(branch) {
  return String(branch ?? '')
    .replace(LATIN_TRANSLIT_RE, ch => LATIN_TRANSLITERATIONS[ch])
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

export function validateSnapshotTag(tag) {
  if (typeof tag !== 'string' || !TAG_PATTERN.test(tag) || RESERVED_TAGS.test(tag) || SEMVER_RANGE_TAG.test(tag)) {
    throw new Error(
      `Invalid snapshot tag "${tag}": use a non-release tag starting with a letter, containing only letters, numbers, or hyphens, and not a SemVer range such as v1 or x.`,
    );
  }
  return tag;
}

export function resolveSnapshotTag({ requestedTag = '', branch = '' } = {}) {
  const tag = requestedTag || slugifyBranch(branch);
  return validateSnapshotTag(tag);
}

function parseArgs(argv) {
  const options = {
    requestedTag: process.env.REQUESTED_TAG ?? '',
    branch: process.env.GITHUB_REF_NAME ?? '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--requested') {
      if (i + 1 >= argv.length) throw new Error('--requested requires a value');
      options.requestedTag = argv[++i];
    } else if (arg === '--branch') {
      if (i + 1 >= argv.length) throw new Error('--branch requires a value');
      options.branch = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const tag = resolveSnapshotTag(parseArgs(process.argv.slice(2)));
    process.stdout.write(`${tag}\n`);
  } catch (err) {
    console.error(`::error::${err.message}`);
    process.exit(1);
  }
}
