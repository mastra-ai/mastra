import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_REVIEW_STATUS_ANIMATION } from './integrations/github/review-status-reporter.js';
import { DEFAULT_REVIEW_ASSETS_BASE_URL, reviewAssetsBaseUrl } from './review-assets.js';
import { layOutReview } from './review-layout.js';

const REPOSITORY = 'https://raw.githubusercontent.com/mastra-ai/mastra/main/';
const repositoryRoot = new URL('../../../', import.meta.url);

describe('the pictures Factory links in a GitHub review', () => {
  const reviews = ([1, 2, 3, 4, 5] as const).flatMap(level =>
    (['approve', 'request-changes'] as const).map(verdict =>
      layOutReview({ verdict, mergeRisk: { level, reason: 'A reason.' }, provider: 'github' }),
    ),
  );
  const { width: _, ...working } = DEFAULT_REVIEW_STATUS_ANIMATION;
  const urls = new Set([
    ...Object.values(working),
    ...reviews.flatMap(body => [...body.matchAll(/(?:src|srcset)="([^"]+)"/g)].map(match => match[1]!)),
  ]);

  it('covers the working picture, both verdicts and every merge risk, in two themes', () => {
    expect(urls.size).toBe(3 + 2 * 2 + 5 * 2);
  });

  it.each([...urls])('%s is a file in this repository', url => {
    expect(url.startsWith(REPOSITORY)).toBe(true);
    expect(existsSync(fileURLToPath(new URL(url.slice(REPOSITORY.length), repositoryRoot)))).toBe(true);
  });
});

describe('reviewAssetsBaseUrl', () => {
  it('serves the pictures from the repository by default', () => {
    expect(reviewAssetsBaseUrl({})).toBe(DEFAULT_REVIEW_ASSETS_BASE_URL);
    expect(reviewAssetsBaseUrl({ FACTORY_REVIEW_ASSETS_BASE_URL: '  ' })).toBe(DEFAULT_REVIEW_ASSETS_BASE_URL);
  });

  it('uses a configured http(s) base URL without its trailing slash', () => {
    expect(reviewAssetsBaseUrl({ FACTORY_REVIEW_ASSETS_BASE_URL: ' https://assets.example.com/review/ ' })).toBe(
      'https://assets.example.com/review',
    );
  });

  it.each(['javascript:alert(1)', 'not a url', 'https://a.test/"><script>', 'ftp://a.test/review'])(
    'ignores a base URL it cannot put in an attribute: %s',
    value => {
      expect(reviewAssetsBaseUrl({ FACTORY_REVIEW_ASSETS_BASE_URL: value })).toBe(DEFAULT_REVIEW_ASSETS_BASE_URL);
    },
  );
});
