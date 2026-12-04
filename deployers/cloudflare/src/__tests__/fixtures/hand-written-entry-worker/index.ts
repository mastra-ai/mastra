import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MastraServer } from '@mastra/hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';
import { Hono } from 'hono';

// A Worker entry written by hand, as users of the server adapter write it: no deployer, no generated entry.
const mastra = new Mastra({
  agents: {
    support: new Agent({
      id: 'support',
      name: 'Support',
      instructions: 'You help customers.',
      model: 'openai/gpt-5-mini',
    }),
  },
});

let app: Hono<{ Bindings: HonoBindings; Variables: HonoVariables }> | undefined;

export default {
  async fetch(request: Request, env: HonoBindings, ctx: ExecutionContext) {
    if (!app) {
      const created = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>();
      await new MastraServer({ app: created, mastra }).init();
      app = created;
    }
    if (new URL(request.url).pathname === '/import-meta-url') {
      return Response.json({ type: typeof import.meta.url });
    }
    return app.fetch(request, env, ctx);
  },
};
