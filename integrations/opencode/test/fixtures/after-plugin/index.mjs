// Records what the built plugin's `context` hook produced, for test/contract/context.test.ts. The
// harness lists this package after `@mastra/opencode`, so its hook runs right after the plugin's
// (packages/core/src/plugin/supervisor.ts activates package plugins in config order). Plain
// JavaScript so the host loads it without a build.

const key = Symbol.for('mastra-om.after');

/** Shared with the test file in the same process. */
const calls = (globalThis[key] ??= []);

/** The plugin's process-wide runtime, which the built plugin keeps on `globalThis`. */
function runtime() {
  return globalThis[Symbol.for('mastra-om')]?.runtime;
}

export default {
  id: 'mastra-om-after',
  /** Registers the recording hook for one location. */
  async setup(ctx) {
    await ctx.session.hook('context', async (event) => {
      const end = performance.now();
      const at = Date.now();
      const entry = {
        sessionID: event.sessionID,
        end,
        at,
        sent: event.messages.map((message) => message.id ?? '-'),
        system: event.system.map((part) => part.text),
      };
      const plugin = runtime();
      if (plugin !== undefined && plugin.status.get(event.sessionID).managed) {
        const engine = plugin.engine(event.sessionID);
        const state = plugin.session(event.sessionID);
        const { messages } = await engine
          .getStorage()
          .listMessages({ threadId: event.sessionID, perPage: false, orderBy: { field: 'createdAt', direction: 'ASC' } });
        // Structured clones keep `createdAt` a Date, as the engine's comparisons expect.
        entry.rows = structuredClone(messages);
        entry.record = structuredClone(await engine.getRecord(event.sessionID, event.sessionID));
        entry.step = state.step;
        entry.floor = state.floorRetained?.ids ?? [];
      }
      calls.push(entry);
    });
  },
};
