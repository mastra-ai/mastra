import type { SlashInput } from '../host/tui-host.js';
import { NOT_INSTALLED } from '../ui/format.js';
import type { SessionView } from '../ui/view-state.js';

export type MemoryCommand =
  { kind: 'settings' } | { kind: 'view' } | { kind: 'attach' } | { kind: 'clear' } | { kind: 'unknown'; input: string };

export const MEMORY_USAGE = 'Use /memory, /memory view, /memory attach or /memory clear.';

export const ATTACH_RUNNING = 'Attaching is already running.';

/** Case and surrounding spaces do not matter; extra words make it unknown. */
export function parseMemoryArgs(input: SlashInput): MemoryCommand {
  const text = (input ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (text === '' || text === 'settings') return { kind: 'settings' };
  if (text === 'view') return { kind: 'view' };
  if (text === 'attach') return { kind: 'attach' };
  if (text === 'clear') return { kind: 'clear' };
  return { kind: 'unknown', input: (input ?? '').trim() };
}

/** An unknown status still calls: the server answers `unavailable` when it cannot attach. */
export function attachCheck(view: SessionView | undefined): { start: true } | { start: false; notice: string } {
  const status = view?.status;
  if (view?.availability === 'unavailable') return { start: false, notice: NOT_INSTALLED };
  if (status === undefined) return { start: true };
  if (status.attach !== undefined) return { start: false, notice: ATTACH_RUNNING };
  if (status.managed) return { start: false, notice: 'Memory is already on for this session.' };
  if (status.reason === 'child') return { start: false, notice: 'Subagent sessions do not have their own memory.' };
  return { start: true };
}
