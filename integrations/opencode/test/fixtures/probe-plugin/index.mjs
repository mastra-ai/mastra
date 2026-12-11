// Probe plugin for the host contract tests (spikes S1 to S5 in the design plan). The host loads it
// from this directory like any local plugin, once per location. It records what OpenCode hands
// its hooks into a process-wide object the tests read, and runs the helper-session model call the
// Observer will use. Plain JavaScript so the host loads it without a build.

const key = Symbol.for('mastra-om.probe');

/** Shared by every location's copy of this module, and by the test file in the same process. */
const state = (globalThis[key] ??= {
  /** One entry per evaluation of this module, with the URL it was loaded from. */
  evaluations: [],
  /** Location directories, one per `setup`. */
  setups: [],
  /** Plugin contexts, one per `setup`, for tests that call the plugin API directly. */
  contexts: [],
  /** Every `context` hook payload, as plain JSON. */
  context: [],
  /** Every `generate` hook payload the probe rewrote. */
  generate: [],
  /** Every `compaction` hook payload. */
  compaction: [],
  /** Sessions whose next `context` call runs a helper-session request from inside the hook. */
  triggers: new Set(),
  /** Results of helper-session requests. */
  helper: [],
  /** Pending nonces and the prompt each one is rewritten to. */
  nonces: new Map(),
  /** Set by a test: returns the compaction result for an event, or undefined to leave it. */
  compactionResult: undefined,
  helperCall,
});
state.evaluations.push(import.meta.url);

/** A JSON copy, because hook payloads hold class instances and are mutated after the hook. */
function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** Resolves with `promise`, or rejects after `ms` so a deadlock shows up as a timeout. */
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Runs the Observer request path: a hidden child session of `parentID` on the `observer` agent's
 * model, then `ctx.session.generate` with a nonce the `generate` hook rewrites. Never throws; the
 * outcome is recorded and returned.
 */
async function helperCall(ctx, parentID, via) {
  const started = Date.now();
  const nonce = `om-probe-nonce-${Math.random().toString(36).slice(2)}`;
  state.nonces.set(nonce, `PROBE-REWRITTEN ${nonce}`);
  let entry;
  try {
    const agent = (await ctx.agent.get({ agentID: 'observer' })).data;
    const child = await ctx.session.create({
      parentID,
      agent: 'observer',
      model: agent.model,
      title: 'Observational Memory',
    });
    const result = await withTimeout(ctx.session.generate({ sessionID: child.id, prompt: nonce }), 30_000);
    entry = {
      via,
      nonce,
      parentID,
      childID: child.id,
      agentModel: agent.model,
      ...plain(result),
      ms: Date.now() - started,
    };
  } catch (error) {
    entry = { via, nonce, parentID, error: String(error), ms: Date.now() - started };
  } finally {
    state.nonces.delete(nonce);
  }
  state.helper.push(entry);
  return entry;
}

export default {
  id: 'mastra-om-probe',
  /** Registers the probe's agent and hooks for one location. */
  async setup(ctx) {
    state.setups.push(ctx.location.directory);
    state.contexts.push(ctx);

    // Shaped like OpenCode's built-in `title` agent (packages/core/src/plugin/agent.ts). The model
    // set here is the default that `agents.observer.model` in the config should override.
    /** Adds the hidden `observer` agent. */
    const addObserver = editor => {
      editor.update('observer', agent => {
        agent.name = 'Observer';
        agent.mode = 'primary';
        agent.hidden = true;
        agent.model = { providerID: 'contract', id: 'scripted' };
        agent.permissions.push({ action: '*', resource: '*', effect: 'deny' });
      });
    };
    await ctx.agent.transform(addObserver);

    /** Records every `context` payload, and runs a helper request from inside the hook when asked. */
    const onContext = async event => {
      state.context.push({
        sessionID: event.sessionID,
        agent: event.agent,
        model: plain(event.model),
        system: event.system.map(part => part.text),
        messages: plain(event.messages),
        tools: Object.keys(event.tools),
        options: plain(event.options),
      });
      if (state.triggers.delete(event.sessionID)) await helperCall(ctx, event.sessionID, 'context-hook');
    };
    await ctx.session.hook('context', onContext);

    /** Rewrites a helper request that carries a pending nonce; leaves every other request alone. */
    const onGenerate = event => {
      const text = JSON.stringify(event.messages);
      for (const [nonce, prompt] of state.nonces) {
        if (!text.includes(nonce)) continue;
        state.generate.push({
          sessionID: event.sessionID,
          agent: event.agent,
          model: plain(event.model),
          system: event.system.map(part => part.text),
          messages: plain(event.messages),
          tools: Object.keys(event.tools),
        });
        event.system = [{ type: 'text', text: 'PROBE-SYSTEM' }];
        event.messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }];
        event.tools = {};
        return;
      }
    };
    await ctx.session.hook('generate', onGenerate);

    /** Records every `compaction` payload and sets the result a test asked for. */
    const onCompaction = event => {
      state.compaction.push({
        sessionID: event.sessionID,
        agent: event.agent,
        messages: plain(event.messages),
      });
      const result = state.compactionResult?.(event);
      if (result) event.result = result;
    };
    await ctx.session.hook('compaction', onCompaction);
  },
};
