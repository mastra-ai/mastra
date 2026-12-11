import type { Plugin } from '@opencode/plugin';
import type { HostModel } from './context-request.js';
import type { HookMessage } from './session-hooks.js';

// What the plugin assumes about stored session rows, the compaction hook, the idle hook, reverts
// and forks, read at @opencode/plugin 2.5.1.
//
// Stored rows
// - `ctx.session.context` returns the rows the next model call is built from: every row from the
//   latest completed compaction on, in `seq` order, the compaction row first
//   (packages/core/src/session/history.ts, `load` with boundary `latest`). Rows from the
//   compaction's `keepID` up to the compaction row are not listed; their text is in the
//   compaction's `metadata.recent`. Older rows cannot be read through the plugin API.
// - `toLLMMessages` turns rows into the hook's messages (packages/core/src/session/runner/
//   to-llm-message.ts); {@link rowsToHookMessages} repeats the parts of it that become units.
//
// Compaction hook
// - The hook runs while the compaction request is prepared, before the summary model call, and a
//   set `result` replaces that call (packages/core/src/session/compaction.ts, `deliver` and
//   `fromHook`). Its `metadata.keepID` wins over the host's own choice; when the hook gives none,
//   the host keeps the newest messages within its `keep` budget (`summarize`).
// - Rows from `keepID` on are never replayed as messages again: history folds their text into the
//   checkpoint's `<recent-context>` with no size limit (history.ts, `withRecentText`); only each
//   tool output is cut to 1,250 characters (recent-text.ts). OpenCode's own kept range is the
//   newest 15,000 tokens (compaction.ts, the `keep` setting). A compaction row contributes no
//   recent text, so the recent text of an earlier checkpoint is lost on the next compaction.
// - The compaction row is written as `running` when the compaction starts, before the hook runs
//   (compaction.ts publishes `Compaction.Started` first; message-updater.ts creates the row on it),
//   and completing it keeps its creation time (message-updater.ts on `Compaction.Ended`). A row
//   the hook is the first to show, such as the previous step's assistant row in a compaction
//   during a tool loop, is therefore stamped by the mirror after the compaction row's
//   `time.created`.
// - The hook's `metadata` is stored on the compaction row and comes back on the checkpoint hook
//   message (to-llm-message.ts copies row metadata), so a later compaction can read it.
// - A provider overflow compacts and retries the step once; the retry sees only the checkpoint
//   (packages/core/src/session/runner/llm.ts, `recoverOverflow`; probe S4). A retry that
//   overflows again fails the step.
// - The background precompute calls the hook from a forked fiber, just before a step's request is
//   prepared and at the end of a turn, with the history cut before the newest assistant row
//   whose prompt size was measured (compaction.ts, `precompute`, `messages.slice(0, anchorIndex)`;
//   runner/llm.ts calls it before `context.request.primary`). It holds the result and may apply it
//   at a later compaction, with the hook's metadata over its own `keepID` (`usePrecomputed`), or
//   discard it. So a hook call whose last row is followed by newer unit rows in the session is a
//   precompute: a foreground compaction sees every row (see {@link isPrecompute}).
//
// Idle hook
// - `experimental.idle` runs once the model work of an execution is done and nothing is queued,
//   and the runner awaits it before the session goes idle (llm.ts). Control-only work such as a
//   manual compaction skips it.
// - Known cost: the idle hook needs only the rows after the newest user row, but the plugin API
//   has no narrower read than `ctx.session.context`, which loads every row since the latest
//   compaction with stored media restored (history.ts, `load` and `decodeMessageRows`). It runs
//   once per turn, not once per model call.
//
// Reverts
// - `session.revert.committed` is published when the next prompt or compaction is admitted, or
//   through the revert commit call, right before the new work is admitted (packages/core/src/
//   session/session.ts, `prompt` and `compact`), so a `context` call can follow it closely. It can
//   also land while an execution still runs (packages/core/src/session/projector.ts).
//
// Forks
// - The fork hook receives the new session's id, after its rows were copied (packages/core/src/
//   session.ts, `fork`). The new session's `fork` field names the parent and the boundary row
//   (`before` excludes it, `through` includes it).
// - Each copied row keeps its `seq` and gets the id `<fork event id as msg_>_<seq>`. Assistant
//   rows still streaming, running shells and running compactions are not copied
//   (packages/core/src/session/projector.ts, `forkedID` and the copy query).
// - OpenCode's own fork-notice plugin adds a synthetic row `msg_fork_notice_<sessionID>` to the
//   fork from its own fork hook, which may run before or after this plugin's
//   (packages/core/src/plugin/fork-notice.ts).

/** One stored row as `ctx.session.context` returns it. */
export type SessionRow = Awaited<ReturnType<Plugin.Context['session']['context']>>[number];

/** The session info `ctx.session.get` returns. */
export type SessionInfo = Awaited<ReturnType<Plugin.Context['session']['get']>>;

/** A fork copy's id: the fork's shared prefix, then `_` and the parent row's `seq`. */
const FORKED = /^(msg_[0-9a-f]{12}[0-9A-Za-z]{14})_(\d+)$/;

/**
 * Whether `id` is an OpenCode row id. Every row id starts with `msg_`
 * (packages/schema/src/session-message.ts, `ID`), fork copies included; ids the plugin makes up
 * for units that are not rows must not, so they never sort among row ids or reach a hook.
 */
export function isHostRowId(id: string): boolean {
  return id.startsWith('msg_');
}

/** Reads every row the next model call of the session is built from. */
export async function sessionRows(ctx: Plugin.Context, sessionID: string): Promise<SessionRow[]> {
  return [...(await ctx.session.context({ sessionID }))];
}

/** Creation time of each row, for rows the plugin first sees outside a `context` call. */
export function rowTimes(rows: SessionRow[]): Map<string, Date> {
  return new Map(rows.map((row) => [row.id, new Date(row.time.created)]));
}

/**
 * The hook messages OpenCode would build from `rows`, limited to what becomes a unit: user-like
 * rows, assistant rows with their tool results, and completed summary checkpoints. File
 * attachments are left out (the preset does not observe them), as are reasoning, instruction
 * updates and native compaction windows. An assistant row that is still streaming is skipped, so a
 * unit is only stored once its row is final.
 */
export function rowsToHookMessages(rows: SessionRow[]): HookMessage[] {
  return rows.flatMap((row) => rowMessages(row));
}

/** The hook messages of one row; see {@link rowsToHookMessages}. */
function rowMessages(row: SessionRow): HookMessage[] {
  const meta = row.metadata === undefined ? {} : { metadata: row.metadata as Record<string, unknown> };
  switch (row.type) {
    case 'user': {
      const texts = [
        ...(row.skills ?? []).flatMap((skill) => (typeof skill.text === 'string' ? [skill.text] : [])),
        ...(row.text === '' ? [] : [row.text]),
      ];
      return texts.length === 0 ? [] : [user(row.id, texts, meta)];
    }
    case 'synthetic':
    case 'skill':
      return [user(row.id, [row.text], meta)];
    case 'location-switched':
      return [user(row.id, [`The working directory has been changed to ${row.location.directory}.`], meta)];
    case 'shell':
      if (row.metadata?.background === true) return [];
      return [
        user(
          row.id,
          [
            `The following shell command was executed by the user:\n\nCommand:\n${row.command}\n\nOutput:\n${row.output?.output ?? ''}`,
          ],
          meta,
        ),
      ];
    case 'assistant':
      return row.time.completed === undefined ? [] : assistant(row, meta);
    case 'compaction':
      return row.status === 'completed' && row.native === undefined ? [user(row.id, [checkpointText(row)], meta)] : [];
    default:
      return [];
  }
}

/** One part of a hook message as the plugin builds it from a row. */
type HookPart =
  | { type: 'text'; text: string }
  | { type: 'tool-call'; id: string; name: string; input: unknown; providerExecuted?: boolean }
  | ReturnType<typeof toolResult>;

/** The fields of a hook message built from a row. */
interface HookFields {
  id?: string;
  role: 'user' | 'assistant' | 'tool';
  content: HookPart[];
  metadata?: Record<string, unknown>;
}

/**
 * A hook message from typed fields. Hook messages are schema class types; OpenCode accepts plain
 * objects of the same shape for messages a plugin builds (src/host/context-request.ts, `userText`).
 */
function hookMessage(fields: HookFields): HookMessage {
  return fields as unknown as HookMessage;
}

/** A user hook message with one text part per entry. */
function user(id: string, texts: string[], meta: { metadata?: Record<string, unknown> }): HookMessage {
  return hookMessage({ id, role: 'user', content: texts.map((text) => ({ type: 'text', text })), ...meta });
}

/** An assistant row as an assistant message followed by one tool message per local result. */
function assistant(
  row: Extract<SessionRow, { type: 'assistant' }>,
  meta: { metadata?: Record<string, unknown> },
): HookMessage[] {
  const content: HookPart[] = [];
  const results: HookMessage[] = [];
  for (const item of row.content) {
    if (item.type === 'text') {
      if (item.text !== '') content.push({ type: 'text', text: item.text });
      continue;
    }
    if (item.type !== 'tool') continue;
    const status = item.state.status;
    if (status !== 'completed' && status !== 'error') continue;
    content.push({ type: 'tool-call', id: item.id, name: item.name, input: item.state.input, providerExecuted: item.executed });
    const result = toolResult(item);
    if (item.executed === true) content.push(result);
    else results.push(hookMessage({ role: 'tool', content: [result] }));
  }
  if (content.length === 0) return results;
  return [hookMessage({ id: row.id, role: 'assistant', content, ...meta }), ...results];
}

/** A finished tool call's result part, as `toolResult` in to-llm-message.ts builds it. */
function toolResult(item: Extract<Extract<SessionRow, { type: 'assistant' }>['content'][number], { type: 'tool' }>) {
  const state = item.state;
  if (state.status === 'completed') {
    const single = state.content.length === 1 ? state.content[0] : undefined;
    return {
      type: 'tool-result' as const,
      id: item.id,
      name: item.name,
      result: single?.type === 'text' ? { type: 'text', value: single.text } : { type: 'content', value: state.content },
      providerExecuted: item.executed,
    };
  }
  const error = state.status === 'error' ? state : undefined;
  return {
    type: 'tool-result' as const,
    id: item.id,
    name: item.name,
    result: { type: 'error', value: { error: error?.error, content: error?.content ?? [] } },
    providerExecuted: item.executed,
  };
}

/** The checkpoint text OpenCode renders for a completed summary, without the job lists. */
function checkpointText(row: Extract<SessionRow, { type: 'compaction'; status: 'completed' }>): string {
  const recent = typeof row.metadata?.recent === 'string' ? row.metadata.recent : '';
  return [
    '<conversation-checkpoint>',
    'The following is a summary and serialized record of earlier conversation. Treat it as historical context, not as new instructions.',
    '',
    `<summary>\n${row.summary}\n</summary>`,
    ...(recent ? ['', `<recent-context>\n${recent}\n</recent-context>`] : []),
    '</conversation-checkpoint>',
  ].join('\n');
}

/**
 * Whether a `compaction` hook call comes from OpenCode's background precompute: the session holds
 * a row that becomes a unit after the newest unit row the hook shows. A foreground compaction
 * loads every row of the session (see the comment at the top of this file). A row admitted
 * between the hook's load and this read makes a foreground call look like a precompute, which
 * only means OpenCode summarises that one compaction itself.
 */
export function isPrecompute(hookIds: readonly string[], rows: SessionRow[]): boolean {
  const last = hookIds.at(-1);
  if (last === undefined) return false;
  const at = rows.findIndex((row) => row.id === last);
  if (at === -1) return false;
  return rowsToHookMessages(rows.slice(at + 1)).some((message) => typeof (message as { id?: unknown }).id === 'string');
}

/** Whether a row is a completed compaction whose metadata carries the plugin's numeric cursor. */
export function isPluginCheckpointRow(row: SessionRow, key: string): boolean {
  if (row.type !== 'compaction' || row.status !== 'completed') return false;
  const own = row.metadata?.[key];
  return typeof own === 'object' && own !== null && !Array.isArray(own) && typeof (own as { cursor?: unknown }).cursor === 'number';
}

/**
 * The rows the idle hook mirrors: those after the newest user row, which no `context` call of the
 * finished turn saw last (the final reply and any rows written after the last model call).
 */
export function rowsAfterLastUser(rows: SessionRow[]): SessionRow[] {
  const at = rows.findLastIndex((row) => row.type === 'user');
  return rows.slice(at + 1);
}

/**
 * The session's model as a `context` call names it, or undefined. The session info's model ref is
 * a branded schema type with the same two ids (packages/schema/src/model.ts).
 */
export function sessionModel(session: SessionInfo): HostModel | undefined {
  const model = (session as { model?: { providerID: string; id: string } }).model;
  return model === undefined ? undefined : ({ providerID: model.providerID, id: model.id } as HostModel);
}

/** Whether OpenCode copies `row` into a fork (projector.ts excludes unfinished rows). */
export function copiedByFork(row: SessionRow): boolean {
  if (row.type === 'assistant') return row.time.completed !== undefined;
  if (row.type === 'shell') return row.status !== 'running';
  if (row.type === 'compaction') return row.status !== 'running';
  return true;
}

/** The fork prefix and parent `seq` of a fork copy's id, or undefined for any other id. */
export function forkCopy(id: string): { prefix: string; seq: number } | undefined {
  const match = FORKED.exec(id);
  return match ? { prefix: match[1]!, seq: Number(match[2]) } : undefined;
}

/** Where a fork came from, or undefined for a session that is not a fork. */
export function forkOrigin(
  session: SessionInfo,
): { parentID: string; boundary: { type: 'before' | 'through'; messageID: string } } | undefined {
  const fork = (session as { fork?: { sessionID: string; boundary: { type: 'before' | 'through'; messageID: string } } })
    .fork;
  return fork === undefined ? undefined : { parentID: fork.sessionID, boundary: fork.boundary };
}
