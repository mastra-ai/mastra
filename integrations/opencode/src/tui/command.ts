import type { SessionView } from './view-state.js';

// Argument parsing and checks for the `/memory` slash command. The host passes the raw text after
// the command name to `run` (packages/tui/src/component/prompt/index.tsx:203-213,1311-1313 in
// OpenCode at @opencode/plugin 2.5.1); the palette passes nothing.

export type MemoryCommand =
  | { kind: 'settings' }
  | { kind: 'view' }
  | { kind: 'attach' }
  | { kind: 'clear' }
  | { kind: 'unknown'; input: string };

/** The subcommands, for the warning shown on an unknown argument. */
export const MEMORY_USAGE = 'Use /memory, /memory view, /memory attach or /memory clear.';

/** Reads `/memory` arguments. Case and surrounding spaces do not matter; extra words do. */
export function parseMemoryArgs(input: string | undefined): MemoryCommand {
  const text = (input ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (text === '' || text === 'settings') return { kind: 'settings' };
  if (text === 'view') return { kind: 'view' };
  if (text === 'attach') return { kind: 'attach' };
  if (text === 'clear') return { kind: 'clear' };
  return { kind: 'unknown', input: (input ?? '').trim() };
}

/**
 * Whether `/memory attach` should call the server, or a notice explaining why not. Unknown or
 * unloaded status still calls: the server decides and answers `unavailable` when it cannot.
 */
export function attachCheck(view: SessionView | undefined): { start: true } | { start: false; notice: string } {
  const status = view?.status;
  if (view?.availability === 'unavailable') return { start: false, notice: 'Memory is not available on this server.' };
  if (status === undefined) return { start: true };
  if (status.attach !== undefined) return { start: false, notice: 'Attaching is already running.' };
  if (status.managed) return { start: false, notice: 'Memory is already on for this session.' };
  if (status.reason === 'child') return { start: false, notice: 'Subagent sessions do not have their own memory.' };
  return { start: true };
}
