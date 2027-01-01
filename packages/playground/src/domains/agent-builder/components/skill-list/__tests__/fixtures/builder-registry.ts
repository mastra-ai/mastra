import type { BuilderRegistryPopularResponse, BuilderRegistryPreviewResponse } from '@mastra/client-js';

export const popularSkills: BuilderRegistryPopularResponse = {
  skills: [{ id: 'acme/skills/code-review', name: 'code-review', installs: 42, topSource: 'acme/skills' }],
  count: 1,
  limit: 10,
  offset: 0,
};

/** The server drops the frontmatter of the SKILL.md before it answers. */
export const wrappedInstructions: BuilderRegistryPreviewResponse = {
  content: '# Code review\n\nRead the whole diff before\nwriting a comment.',
};
