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
  PROBE_URL: string;
  MODEL_URL: string;
}

/**
 * Storage whose first setup attempt never finishes, so it is still pending when the request that started it ends.
 * That attempt first reports itself to the test's probe server, which answers with headers at once and holds the
 * body. workerd drops that body read when the request ends, so the probe server sees the connection close: that is
 * how the test knows the request has ended. Later attempts run normally.
 */
class GatedStore extends InMemoryStore {
  readonly setupReached: Promise<void>;

  constructor(probeUrl: string) {
    super();
    // InMemoryStore marks itself initialized; run the real init path instead.
    this.hasInitialized = null;
    let reached!: () => void;
    this.setupReached = new Promise(resolve => (reached = resolve));
    const observability = this.stores.observability!;
    const init = observability.init.bind(observability);
    let attempts = 0;
    observability.init = async () => {
      if (attempts++ > 0) return init();
      const probe = await fetch(probeUrl);
      void probe.text().catch(() => {});
      reached();
      await new Promise<void>(() => {});
    };
  }
}

type App = Hono<{ Bindings: Env; Variables: HonoVariables }>;
let app: App | undefined;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    if (!app) {
      const storage = new GatedStore(env.PROBE_URL);
      const mastra = new Mastra({
        storage,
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
      // Flushes and lists the traces the storage exporter has persisted, so the test can tell that its setup finished.
      created.get('/test/traces', async c => {
        await mastra.observability.flush();
        const store = await storage.getStore('observability');
        const { spans } = await store!.listTraces({});
        return c.json(spans.map(span => ({ name: span.name, entityId: span.entityId })));
      });
      await new MastraServer({ app: created, mastra }).init();
      app = created;
      // Answer the first request only once its setup attempt is held, so that attempt is pending when the request ends.
      const response = await app.fetch(request, env, ctx);
      await storage.setupReached;
      return response;
    }
    return app.fetch(request, env, ctx);
  },
};
