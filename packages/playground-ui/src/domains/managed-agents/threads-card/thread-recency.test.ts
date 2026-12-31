import { describe, expect, it } from 'vitest';
import { updatedWithin } from './thread-recency';

const now = Date.UTC(2026, 10, 30, 12);
const daysAgo = (days: number) => new Date(now - days * 24 * 60 * 60 * 1000);

describe('updatedWithin', () => {
  it('keeps every thread for Any time and cuts at the window edge otherwise', () => {
    expect(updatedWithin({ updatedAt: daysAgo(400), recency: 'any', now })).toBe(true);
    expect(updatedWithin({ updatedAt: daysAgo(0.5), recency: 'day', now })).toBe(true);
    expect(updatedWithin({ updatedAt: daysAgo(2), recency: 'day', now })).toBe(false);
    expect(updatedWithin({ updatedAt: daysAgo(7), recency: 'week', now })).toBe(true);
    expect(updatedWithin({ updatedAt: daysAgo(31), recency: 'month', now })).toBe(false);
  });
});
