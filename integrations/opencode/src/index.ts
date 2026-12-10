import { Plugin } from '@opencode/plugin';
import { z } from 'zod';
import { parseOptions } from './config.js';
import type { Options } from './config.js';
import { register as registerAgents } from './server/agents.js';
import { register as registerCompaction } from './server/compaction.js';
import type { Cleanup, Register } from './server/contracts.js';
import { register as registerHandlers, registerInert } from './server/handlers.js';
import { attachBacklog, register as registerLifecycle } from './server/lifecycle.js';
import { warn } from './server/log.js';
import { createMirror } from './server/mirror.js';
import { register as registerModel, roleModel } from './server/model.js';
import { getRuntime } from './server/runtime.js';
import { register as registerSessionEnd } from './server/session-end.js';
import { createStatusStore } from './server/status.js';
import { register as registerTurn } from './server/turn.js';

/**
 * Server modules in registration order. Agents and the `generate` hook come before the `context`
 * hook so the first managed call can already reach the Observer.
 */
const MODULES: ReadonlyArray<readonly [name: string, register: Register]> = [
  ['agents', registerAgents],
  ['model', registerModel],
  ['turn', registerTurn],
  ['session-end', registerSessionEnd],
  ['handlers', registerHandlers],
  ['compaction', registerCompaction],
  ['lifecycle', registerLifecycle],
];

/**
 * Server part, loaded by the OpenCode server once per location. Each location registers its own
 * hooks and RPC handlers; the database, engines, session state and event subscriber are shared
 * through the process-wide runtime.
 */
export default Plugin.define({
  id: 'mastra-om',
  /** Wires every module for this location. Never throws, so a fault leaves OpenCode running without memory. */
  async setup(ctx) {
    const options = readOptions(ctx.options);
    if (typeof options === 'string') {
      await inert(ctx, options);
      return;
    }
    const runtime = getRuntime(options, {
      roleModel,
      statusStore: createStatusStore,
      mirror: createMirror,
      attach: attachBacklog,
    });
    try {
      await runtime.ready();
    } catch (error) {
      warn('The memory database could not be opened; memory is off', error);
      await inert(ctx, `The memory database could not be opened: ${message(error)}`);
      return;
    }

    const cleanups: Cleanup[] = [];
    const registered: string[] = [];
    for (const [name, register] of MODULES) {
      try {
        const cleanup = await register(ctx, runtime);
        if (cleanup) cleanups.push(cleanup);
        registered.push(name);
      } catch (error) {
        // One broken module must not take the others, or the host's other plugins, down with it.
        warn(`Registering ${name} failed`, error);
      }
    }
    const disconnect = runtime.connect(ctx, registered);

    /** Undoes this location's registrations, newest first, then leaves the runtime. */
    return async () => {
      for (const cleanup of cleanups.reverse()) {
        try {
          await cleanup();
        } catch (error) {
          warn('A module cleanup failed', error);
        }
      }
      try {
        await disconnect();
      } catch (error) {
        warn('Leaving the runtime failed', error);
      }
    };
  },
});

/** Parses the options, or returns a message naming the bad field. */
function readOptions(input: unknown): Options | string {
  try {
    return parseOptions(input);
  } catch (error) {
    const reason = error instanceof z.ZodError ? z.prettifyError(error) : message(error);
    warn(`Invalid plugin options; memory is off. ${reason}`);
    return reason;
  }
}

/** Registers the inert RPC handlers, so the TUI can still say why memory is off. */
async function inert(ctx: Plugin.Context, reason: string): Promise<void> {
  try {
    await registerInert(ctx, reason);
  } catch (error) {
    warn('Registering the inert handlers failed', error);
  }
}

/** The message of an unknown thrown value. */
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
