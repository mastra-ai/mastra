import { Plugin } from '@opencode/plugin';
import { z } from 'zod';
import { describeOptionsError, parseOptions } from './config.js';
import type { Options } from './config.js';
import { register as registerAgents } from './server/agents.js';
import { register as registerCompaction } from './server/compaction.js';
import type { Cleanup, InertReason, Register } from './server/contracts.js';
import { register as registerHandlers, registerInert } from './server/handlers.js';
import { attachBacklog, register as registerLifecycle } from './server/lifecycle.js';
import { warn } from './server/log.js';
import { createMirror } from './server/mirror.js';
import { register as registerModel, roleModel } from './server/model.js';
import { getRuntime } from './server/runtime.js';
import type { Connection, ProcessRuntime } from './server/runtime.js';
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
    if (typeof options === 'string') return inert(ctx, { reason: 'invalid-options', message: options });
    let runtime: ProcessRuntime;
    let connection: Connection;
    try {
      runtime = getRuntime(options, {
        roleModel,
        statusStore: createStatusStore,
        mirror: createMirror,
        attach: attachBacklog,
      });
      // A retired build gets a disposed runtime; registering hooks against it would do nothing useful.
      if (runtime.disposed) {
        return inert(ctx, {
          reason: 'error',
          message: 'A newer build of the plugin runs in this OpenCode process; reload this location',
        });
      }
      // Reserved before the first await, so another location leaving during setup cannot dispose
      // the runtime under this one.
      connection = runtime.connect(ctx);
    } catch (error) {
      warn('Creating the memory runtime failed; memory is off', error);
      return inert(ctx, { reason: 'error', message: `Creating the memory runtime failed: ${message(error)}` });
    }
    try {
      await runtime.ready();
    } catch (error) {
      warn('The memory database could not be opened; memory is off', error);
      await leave(connection);
      return inert(ctx, { reason: 'error', message: `The memory database could not be opened: ${message(error)}` });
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
    connection.registered(registered);

    /** Undoes this location's registrations, newest first, then leaves the runtime. */
    return async () => {
      for (const cleanup of cleanups.reverse()) {
        try {
          await cleanup();
        } catch (error) {
          warn('A module cleanup failed', error);
        }
      }
      await leave(connection);
    };
  },
});

/** Removes a location from the runtime, logging instead of throwing into the host. */
async function leave(connection: Connection): Promise<void> {
  try {
    await connection.disconnect();
  } catch (error) {
    warn('Leaving the runtime failed', error);
  }
}

/** Parses the options, or returns a message naming the bad field. */
function readOptions(input: unknown): Options | string {
  try {
    return parseOptions(input);
  } catch (error) {
    const reason = error instanceof z.ZodError ? describeOptionsError(error) : message(error);
    warn(`Invalid plugin options; memory is off. ${reason}`);
    return reason;
  }
}

/**
 * Registers the inert RPC handlers, so the TUI can still say why memory is off. Returns their
 * cleanup for `setup` to hand to the host, so a later load in the same location is not shadowed
 * by a stale registration.
 */
async function inert(ctx: Plugin.Context, reason: InertReason): Promise<Cleanup | undefined> {
  try {
    const cleanup = await registerInert(ctx, reason);
    if (!cleanup) return undefined;
    return async () => {
      try {
        await cleanup();
      } catch (error) {
        warn('Removing the inert handlers failed', error);
      }
    };
  } catch (error) {
    warn('Registering the inert handlers failed', error);
    return undefined;
  }
}

/** The message of an unknown thrown value. */
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
