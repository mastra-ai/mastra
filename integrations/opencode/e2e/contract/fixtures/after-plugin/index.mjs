// Records what the plugin's `context` hook produced, for the contract tests. Listed after
// `@mastra/opencode`, so its hook runs right after the plugin's (plugin/supervisor.ts).

const key = Symbol.for('mastra-om.after');
const calls = (globalThis[key] ??= []);

function runtime() {
  return globalThis[Symbol.for('mastra-om')]?.runtime;
}

export default {
  id: 'mastra-om-after',
  async setup(ctx) {
    await ctx.session.hook('context', async event => {
      const end = performance.now();
      const at = Date.now();
      const entry = {
        sessionID: event.sessionID,
        end,
        at,
        sent: event.messages.map(message => message.id ?? '-'),
        system: event.system.map(part => part.text),
      };
      const plugin = runtime();
      if (plugin !== undefined && plugin.status.get(event.sessionID).managed) {
        const engine = plugin.engine(event.sessionID);
        const state = plugin.session(event.sessionID);
        // Inside the session mutex, so a revert's writes are never read half done.
        await state.mutex.run(async () => {
          const { messages } = await engine.getStorage().listMessages({
            threadId: event.sessionID,
            perPage: false,
            orderBy: { field: 'createdAt', direction: 'ASC' },
          });
          // Structured clones keep `createdAt` a Date, as the engine's comparisons expect.
          entry.rows = structuredClone(messages);
          entry.record = structuredClone(await engine.getRecord(event.sessionID, event.sessionID));
        });
        entry.step = state.step;
        entry.floor = state.floorRetained?.ids ?? [];
      }
      calls.push(entry);
    });
  },
};
