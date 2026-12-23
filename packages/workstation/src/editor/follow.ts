import { posix } from 'node:path';
import type { CodingEvent } from '../coding/run-bridge.js';

/** A Vim string literal for any text. */
export const vimString = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** Mastra Code's tools that write a file, each naming it in `path`. */
const EDIT_TOOLS = new Set(['write_file', 'string_replace_lsp', 'ast_smart_edit']);

/**
 * Reads the files a run changed from its events: an edit tool's `path` once the tool ends without
 * an error or a decline, resolved against the run's directory.
 */
export class EditedFiles {
  readonly #pending = new Map<string, string>();

  constructor(private readonly cwd: string) {}

  /** The file `event` finished editing, if it did. */
  next(event: CodingEvent): string | undefined {
    if (event.type === 'tool_start') {
      const path = (event.args as { path?: unknown } | null)?.path;
      if (EDIT_TOOLS.has(event.toolName) && typeof path === 'string' && path)
        this.#pending.set(event.toolCallId, posix.resolve(this.cwd, path));
      return undefined;
    }
    if (event.type !== 'tool_end') return undefined;
    const path = this.#pending.get(event.toolCallId);
    this.#pending.delete(event.toolCallId);
    return path && !event.isError && !event.denied ? path : undefined;
  }
}

/** `opened`: Neovim shows the file. `modified`/`busy`: left alone, the buffer had unsaved changes or the user was typing. */
export type FollowResult = 'opened' | 'modified' | 'busy';

/**
 * Shows `path` in Neovim's current window, re-read from disk, unless that would discard unsaved
 * changes or interrupt typing. One expression, so nothing can change between the check and the edit.
 */
export async function followEdit(remote: (expression: string) => Promise<string>, path: string): Promise<FollowResult> {
  const result = await remote(
    `&modified ? 'modified' : mode() !=# 'n' ? 'busy' : [execute('silent edit ' . fnameescape(${vimString(path)})), 'opened'][1]`,
  );
  const answer = result.trim();
  if (answer === 'opened' || answer === 'modified' || answer === 'busy') return answer;
  throw new Error(answer || 'Neovim gave no answer.');
}
