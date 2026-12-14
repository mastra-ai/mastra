import { describe, expect, it } from 'vitest';
import { FEATURED_MODELS, featuredEntries, groupByLab, modelLab, modelPath } from '../model-picker-labs';

describe('modelLab', () => {
  it("reads a router's id prefix, in the lab's own spelling", () => {
    expect(modelLab('mastra', 'openai/gpt-5-mini')).toBe('openai');
    expect(modelLab('openrouter', 'x-ai/grok-4')).toBe('xai');
    expect(modelLab('mastra', '~anthropic/claude-opus-latest')).toBe('anthropic');
  });

  it("names the lab of a reseller's bare id, else falls back to the provider", () => {
    expect(modelLab('github-copilot', 'claude-sonnet-4.6')).toBe('anthropic');
    expect(modelLab('openai-codex', 'gpt-5-codex')).toBe('openai');
    expect(modelLab('acme', 'widget-1')).toBe('acme');
  });
});

describe('modelPath', () => {
  it('is the id with its lab, without the alias mark', () => {
    expect(modelPath('openai', 'gpt-5')).toBe('openai/gpt-5');
    expect(modelPath('mastra', '~anthropic/claude-opus-latest')).toBe('anthropic/claude-opus-latest');
  });
});

describe('featuredEntries', () => {
  it("picks the newest of each headline family in the lab's order, skipping aliases and dated duplicates", () => {
    const entries = [
      { id: 'claude-sonnet-4.6', releaseDate: '2026-02-17' },
      { id: '~claude-opus-latest' },
      { id: 'claude-opus-4-7-20260416', releaseDate: '2026-04-16' },
      { id: 'claude-opus-4-6', releaseDate: '2026-02-05' },
      { id: 'claude-3-haiku', releaseDate: '2024-03-07' },
    ].map(model => ({ model, lab: 'anthropic' }));
    const [lab] = groupByLab(entries, FEATURED_MODELS);
    if (!lab) throw new Error('no lab');

    expect(featuredEntries(lab, FEATURED_MODELS).map(entry => entry.model.id)).toEqual([
      'claude-opus-4-7-20260416',
      'claude-sonnet-4.6',
    ]);
  });

  it("matches a host's global pattern the same way every time", () => {
    const entries = [
      { id: 'claude-opus-4-7', releaseDate: '2026-04-16' },
      { id: 'claude-opus-4-6', releaseDate: '2026-02-05' },
    ].map(model => ({ model, lab: 'anthropic' }));
    const featured = { anthropic: [/^claude-opus-/g] };
    const [lab] = groupByLab(entries, featured);
    if (!lab) throw new Error('no lab');

    expect(featuredEntries(lab, featured).map(entry => entry.model.id)).toEqual(['claude-opus-4-7']);
    expect(featuredEntries(lab, featured).map(entry => entry.model.id)).toEqual(['claude-opus-4-7']);
  });
});

describe('groupByLab', () => {
  it('orders featured labs first, in the featured order, then the rest by size', () => {
    const entries = ['acme', 'openai', 'beta', 'anthropic', 'beta'].map((lab, index) => ({
      model: { id: `m${index}` },
      lab,
    }));

    expect(groupByLab(entries, FEATURED_MODELS).map(lab => lab.id)).toEqual(['anthropic', 'openai', 'beta', 'acme']);
  });
});
