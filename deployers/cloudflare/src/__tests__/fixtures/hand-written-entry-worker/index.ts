// Runs in workerd (see ../../../workerd-cross-request-init.test.ts). A Worker entry written by hand, as users of
// the server adapter write it: no deployer, no generated entry, and Mastra built inside the first request.
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraServer } from '@mastra/hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';
import { MastraStorageExporter, Observability } from '@mastra/observability';
import { Hono } from 'hono';

interface Env extends HonoBindings {
  GATE_URL: string;
  MODEL_URL: string;
}

/** Storage whose setup holds until the test opens the gate. */
class GatedStore extends InMemoryStore {
  constructor(gateUrl: string) {
    super();
    // InMemoryStore marks itself initialized; run the real init path instead.
    this.hasInitialized = null;
    const observability = this.stores.observability!;
    const init = observability.init.bind(observability);
    observability.init = async () => {
      await (await fetch(gateUrl)).text();
      await init();
    };
  }
}

type App = Hono<{ Bindings: Env; Variables: HonoVariables }>;
let app: App | undefined;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    if (!app) {
      const mastra = new Mastra({
        storage: new GatedStore(env.GATE_URL),
        observability: new Observability({
          configs: {
            default: { serviceName: 'cross-request-init', exporters: [new MastraStorageExporter()] },
          },
        }),
        agents: {
          support: new Agent({
            id: 'support',
            name: 'Support',
            instructions: 'You help customers.',
            model: { id: 'openai/gpt-4o-mini', url: env.MODEL_URL, apiKey: 'aimock-test-key' },
          }),
        },
      });
      const created: App = new Hono();
      await new MastraServer({ app: created, mastra }).init();
      app = created;
    }
    return app.fetch(request, env, ctx);
  },
};
