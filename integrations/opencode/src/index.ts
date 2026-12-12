import { Plugin } from '@opencode/plugin';
import { z } from 'zod';
import { describeOptionsError, parseOptions } from './config.js';
import type { Options } from './config.js';
import { register as registerAgents } from './server/agents.js';
import { attachBacklog } from './server/attach.js';
import { register as registerCompaction } from './server/compaction.js';
import { registerHandlers, registerInert } from './server/handlers.js';
import type { InertReason } from './server/handlers.js';
import { register as registerLifecycle, registerSessionEnd } from './server/lifecycle.js';
import { messageOf, warn } from './server/log.js';
import { createMirror } from './server/mirror.js';
import { register as registerModel, roleModel } from './server/model.js';
import { createProject } from './server/project.js';
import type { Project } from './server/project.js';
import { register as registerRecall } from './server/recall.js';
import { getRuntime } from './server/runtime.js';
import type { Cleanup, Connection, ProcessRuntime, Runtime } from './server/runtime.js';
import { createStatusStore } from './server/status.js';
import { register as registerTurn } from './server/turn.js';
import * as texts from './texts.js';

/** Each server module exports one; `setup` calls them in this order per location. */
type Register = (project: Project, runtime: Runtime) => Promise<void | Cleanup>;

// Agents and the `generate` hook come before the `context` hook, so the first call can reach the Observer.
const MODULES: ReadonlyArray<readonly [name: string, register: Register]> = [
  ['agents', registerAgents],
  ['model', registerModel],
  ['turn', registerTurn],
  ['session-end', registerSessionEnd],
  ['handlers', registerHandlers],
  ['compaction', registerCompaction],
  ['lifecycle', registerLifecycle],
  ['recall', registerRecall],
];

/**
 * Server part, set up once per location. Each location registers its own hooks and RPC handlers;
 * storage, engines, session state and the event subscriber are shared through the runtime.
 * `setup` never throws: a fault leaves OpenCode running without memory.
 */
export default Plugin.define({
  id: 'mastra-om',
  async setup(ctx) {
    const options = readOptions(ctx.options);
    if (typeof options === 'string') return inert(ctx, { reason: 'invalid-options', message: options });
    const project = createProject(ctx, options);
    let runtime: ProcessRuntime;
    let connection: Connection;
    try {
      runtime = getRuntime({
        roleModel,
        statusStore: enabled => createStatusStore({ enabled }),
        mirror: createMirror,
        attach: attachBacklog,
      });
      if (runtime.disposed) {
        return inert(ctx, {
          reason: 'error',
          message: texts.NEWER_BUILD,
        });
      }
      // Before the first await, so a location leaving meanwhile cannot dispose the runtime.
      connection = runtime.connect(project);
    } catch (error) {
      warn('Creating the memory runtime failed; memory is off', error);
      return inert(ctx, { reason: 'error', message: texts.runtimeFailed(messageOf(error)) });
    }
    try {
      await runtime.ready();
    } catch (error) {
      warn('The memory database could not be opened; memory is off', error);
      await leave(connection);
      return inert(ctx, { reason: 'error', message: texts.databaseFailed(messageOf(error)) });
    }

    const cleanups: Cleanup[] = [];
    const registered: string[] = [];
    for (const [name, register] of MODULES) {
      try {
        const cleanup = await register(project, runtime);
        if (cleanup) cleanups.push(cleanup);
        registered.push(name);
      } catch (error) {
        warn(`Registering ${name} failed`, error);
      }
    }
    connection.registered(registered);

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

async function leave(connection: Connection): Promise<void> {
  try {
    await connection.disconnect();
  } catch (error) {
    warn('Leaving the runtime failed', error);
  }
}

function readOptions(input: unknown): Options | string {
  try {
    return parseOptions(input);
  } catch (error) {
    const reason = error instanceof z.ZodError ? describeOptionsError(error) : messageOf(error);
    warn(`Invalid plugin options; memory is off. ${reason}`);
    return reason;
  }
}

// The cleanup goes back to the host, so a later load in this location is not shadowed by it.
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
