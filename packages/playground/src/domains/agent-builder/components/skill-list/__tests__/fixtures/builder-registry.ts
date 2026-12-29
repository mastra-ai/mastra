import type { BuilderRegistryPopularResponse, BuilderRegistryPreviewResponse } from '@mastra/client-js';

export const popularSkills: BuilderRegistryPopularResponse = {
  skills: [{ id: 'acme/skills/code-review', name: 'code-review', installs: 42, topSource: 'acme/skills' }],
  count: 1,
  limit: 10,
  offset: 0,
};

export const skillFileWithFrontmatter: BuilderRegistryPreviewResponse = {
  content: `---
name: code-review
description: Review a pull request before it merges.
---

# Code review

Read the whole diff before
writing a comment.
`,
};
