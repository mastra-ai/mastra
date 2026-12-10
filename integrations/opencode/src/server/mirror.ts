import type { Mirror, Runtime } from './contracts.js';

/**
 * Creates the insert-only mirror of OpenCode rows in Mastra storage. A stub until WP3 replaces
 * this file: it stores nothing, so no session has mirrored units yet.
 */
export function createMirror(_runtime: Runtime): Mirror {
  return {
    /** Stores nothing. */
    async sync() {
      return { stored: [], added: [] };
    },
    /** Has nothing to remove. */
    async removeFrom() {
      return [];
    },
    /** Has nothing to clear. */
    async clear() {},
  };
}
