import { describe, expect, it } from 'vitest';
import { DEFAULT_REVIEW_STATUS_ANIMATION } from './integrations/github/review-status-reporter.js';
import { DEFAULT_REVIEW_ASSETS_BASE_URL, reviewAssetsBaseUrl } from './review-assets.js';
import { layOutReview } from './review-layout.js';
import { MERGE_RISK_LEVELS } from './review-merge-risk.js';

describe('the pictures Factory links in a GitHub review', () => {
  const pictures = (body: string) => [...body.matchAll(/(?:src|srcset)="([^"]+)"/g)].map(match => match[1]!);
  const urls = [
    ...Object.values(DEFAULT_REVIEW_STATUS_ANIMATION).filter(value => typeof value === 'string'),
    ...MERGE_RISK_LEVELS.flatMap(level =>
      (['approve', 'request-changes'] as const).flatMap(verdict =>
        pictures(layOutReview({ verdict, mergeRisk: { level, reason: 'A reason.' }, provider: 'github' })),
      ),
    ),
  ];

  it('are the files drawn at a fixed commit, so a posted review keeps them', () => {
    const pinned = /^https:\/\/raw\.githubusercontent\.com\/mastra-ai\/mastra\/[0-9a-f]{40}\/.+\/([^/]+)\.png$/;
    const themed = (name: string) => [`${name}-dark`, `${name}-light`];
    expect([...new Set(urls.map(url => pinned.exec(url)?.[1]))].sort()).toEqual([
      ...[1, 2, 3, 4, 5].flatMap(level => themed(`merge-risk-${level}`)),
      ...themed('review-approved'),
      ...themed('review-changes'),
      'review-working-dark',
      'review-working-light',
      'review-working-still',
    ]);
  });

  it('shows more lit lines the riskier the change is', () => {
    const meter = (level: (typeof MERGE_RISK_LEVELS)[number]) =>
      /merge-risk-(\d)-light/.exec(
        layOutReview({ verdict: 'approve', mergeRisk: { level, reason: 'A reason.' }, provider: 'github' }),
      )?.[1];
    expect(MERGE_RISK_LEVELS.map(meter)).toEqual(['5', '4', '3', '2', '1']);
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
