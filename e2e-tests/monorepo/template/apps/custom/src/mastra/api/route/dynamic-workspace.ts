import { registerApiRoute } from '@mastra/core/server';

/** `@inner/dynamic-lazy` is only reached through a dynamic import, never statically. */
export const dynamicWorkspaceRoute = registerApiRoute('/dynamic-workspace', {
  method: 'GET',
  handler: async c => {
    const { lazy } = await import('@inner/dynamic-lazy');
    return c.json({ value: lazy('ok') });
  },
});
