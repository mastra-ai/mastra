import { describe, expect, it } from 'vitest';

import { parseTemplateInput } from './github-template-source';

describe('parseTemplateInput', () => {
  it('accepts GitHub repository, degit, path, and ref sources', () => {
    expect(parseTemplateInput('https://github.com/mastra-ai/mastra')).toEqual({
      kind: 'github',
      source: { owner: 'mastra-ai', repo: 'mastra' },
    });
    expect(parseTemplateInput('mastra-ai/mastra/templates/app#main')).toEqual({
      kind: 'github',
      source: { owner: 'mastra-ai', repo: 'mastra', path: 'templates/app', ref: 'main' },
    });
  });

  it('rejects long owner and path inputs without catastrophic backtracking', () => {
    const inputs = [
      `https://github.com/${'a'.repeat(200_000)}-!`,
      `mastra-ai/mastra/${'a.'.repeat(100_000)}!`,
      `mastra-ai/mastra#${'ref-'.repeat(50_000)}!`,
    ];
    for (const input of inputs) {
      const start = performance.now();
      expect(() => parseTemplateInput(input)).toThrow();
      expect(performance.now() - start).toBeLessThan(500);
    }
  });
});
