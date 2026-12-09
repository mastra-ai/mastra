import { z } from 'zod/v4';
import { createTool } from '../../tools';
import type { ToolAction, ToolExecutionContext } from '../../tools/types';
import { isEnvironmentGoneError } from '../sandbox/mastra-sandbox';
import { requireSandbox } from './helpers';
import { resetWorkspaceSandbox } from './recreate-sandbox';

export const RESTART_SANDBOX_TOOL_ID = 'restart_sandbox';

type HostAction = (input: { reason: string; context: ToolExecutionContext }) => Promise<void>;

export interface RestartSandboxToolOptions {
  /** Tool id. Defaults to `restart_sandbox`. */
  id?: string;
  /**
   * Reboots the sandbox. Defaults to the workspace sandbox's `restart()`.
   * Should reject with a 404 or 410 error when the environment is gone.
   */
  restart?: HostAction;
  /**
   * Replaces the sandbox when the agent asks to recreate it, or a restart
   * finds it gone. Defaults to the workspace sandbox's `_reset()`.
   */
  reset?: HostAction;
  /**
   * Ask a person to approve a call, like any tool's `requireApproval`. Pass
   * `({ recreate }) => recreate === true` to approve only recreates.
   */
  requireApproval?: ToolAction<RestartSandboxInput, unknown>['requireApproval'];
}

type RestartSandboxInput = { reason: string; recreate?: boolean };

const RECREATED_NEXT =
  'Your next command starts a fresh sandbox, which runs setup again, so it may take a while. Check the state of your files before going on.';

// One restart at a time per sandbox: a second call would reboot the sandbox the first just brought back.
const inFlight = new WeakMap<object, Promise<unknown>>();

/**
 * A tool the agent calls to recover a sandbox that stopped answering. By
 * default it reboots the sandbox and keeps its files; with `recreate: true`
 * it replaces the sandbox with a fresh one. A restart that finds the sandbox
 * gone replaces it, since its files are already lost.
 */
export function createRestartSandboxTool(options: RestartSandboxToolOptions = {}) {
  return createTool({
    id: options.id ?? RESTART_SANDBOX_TOOL_ID,
    description: [
      'Restart your sandbox when it stops answering: commands that time out even for `echo ok`, usually after heavy builds, tests or installs.',
      "A restart keeps the sandbox's files, including changes you haven't committed, but stops every running process (dev servers, watchers, background jobs), so start the ones you need again.",
      "If the sandbox can't run commands, call it without waiting for anyone.",
      'Pass `recreate: true` only when a restart did not help or setup itself is broken (errors like "onStart hook failed"): it destroys the sandbox and starts a fresh one, and everything not saved elsewhere is lost for good. Save what you can first, and mention what was lost in your reply.',
    ].join(' '),
    inputSchema: z
      .object({
        reason: z.string().trim().min(1).max(500).describe('What went wrong with the sandbox.'),
        recreate: z
          .boolean()
          .optional()
          .describe('Destroy the sandbox and start a fresh one instead of restarting it. Loses every file.'),
      })
      .strict(),
    requireApproval: options.requireApproval,
    execute: async ({ reason, recreate }, context) => {
      const key = context?.workspace?.sandbox ?? options;
      const next = (inFlight.get(key) ?? Promise.resolve())
        .catch(() => undefined)
        .then(() => recover({ reason, recreate: recreate === true, context, options }));
      inFlight.set(key, next);
      return next;
    },
  });
}

async function recover({
  reason,
  recreate,
  context,
  options,
}: {
  reason: string;
  recreate: boolean;
  context: ToolExecutionContext;
  options: RestartSandboxToolOptions;
}) {
  const reset = () => (options.reset ? options.reset({ reason, context }) : resetWorkspaceSandbox(context));
  if (recreate) {
    await reset();
    return { recreated: true, next: RECREATED_NEXT };
  }

  try {
    if (options.restart) {
      await options.restart({ reason, context });
    } else {
      const { sandbox } = requireSandbox(context);
      if (!sandbox.restart) {
        throw new Error("This sandbox can't restart. Call again with recreate: true to replace it, losing its files.");
      }
      await sandbox.restart();
    }
  } catch (error) {
    if (!isEnvironmentGoneError(error)) throw error;
    await reset();
    return { recreated: true, reason: 'The sandbox was already gone, so it was replaced.', next: RECREATED_NEXT };
  }
  return {
    restarted: true,
    next: 'Your files are kept. Processes that were running have stopped, so start the ones you need again.',
  };
}
