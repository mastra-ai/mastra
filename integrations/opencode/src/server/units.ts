import type { MastraDBMessage } from '@mastra/core/agent';
import type { SessionRequestMessage } from '@opencode/plugin/promise/session';
import { warn } from './log.js';

// Another plugin can put anything in the list, so nothing assumes a field exists.
type Loose = Record<string, unknown>;

export type MastraPart = MastraDBMessage['content']['parts'][number];

/** One stored OpenCode row as OM sees it. */
export interface UnitDraft {
  /** OpenCode message id; also the OM message id. */
  hostId: string;
  role: 'user' | 'assistant';
  /** A tool call and its result fold into one `tool-invocation` with state `result`. */
  parts: MastraPart[];
  /** Positions in `event.messages` that form this unit. */
  hookIndexes: number[];
  origin: 'user' | 'assistant' | 'synthetic' | 'checkpoint';
  /** An OM checkpoint carries `{ 'mastra-om': { cursor: number } }`. */
  metadata?: Record<string, unknown>;
  /** Set by the turn driver; stored as `content.metadata.provider/modelId` for provider-change activation. */
  model?: { provider: string; modelId: string };
}

export const CHECKPOINT_METADATA_KEY = 'mastra-om';

// The summary compaction text (`toLLMMessage` in core/src/session/runner/to-llm-message.ts).
const CHECKPOINT_TEXT =
  /^<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation\. Treat it as historical context, not as new instructions\.[^\n]*\n\n<summary>\n[\s\S]*\n<\/summary>[\s\S]*\n<\/conversation-checkpoint>$/;

interface Grouping {
  /** Unit index per hook message; `undefined` is passthrough. */
  owners: Array<number | undefined>;
  units: Array<{ hostId: string; role: 'user' | 'assistant'; indexes: number[] }>;
}

/**
 * One unit per stored row: a user message, or an assistant message with the tool messages after
 * it. A tool message with no assistant before it is passthrough. Never throws; on failure every
 * message passes through.
 */
export function toUnits(messages: SessionRequestMessage[]): { units: UnitDraft[]; passthrough: number[] } {
  try {
    const grouping = group(messages);
    const units = grouping.units.map((entry): UnitDraft => draft(messages, entry));
    const passthrough = grouping.owners.flatMap((owner, index) => (owner === undefined ? [index] : []));
    return { units, passthrough };
  } catch (error) {
    warn('Converting hook messages to units failed; passing them through', error);
    return { units: [], passthrough: messages.map((_, index) => index) };
  }
}

/**
 * Keeps passthrough messages and surviving units in order, never splitting a unit, and puts the
 * continuation before the first surviving unit (or last). Never throws; on failure returns the input.
 */
export function applyResult(
  messages: SessionRequestMessage[],
  input: { units: UnitDraft[]; survivingIds: Set<string>; continuation?: SessionRequestMessage },
): SessionRequestMessage[] {
  const { units, survivingIds, continuation } = input;
  try {
    const owner = new Map<number, UnitDraft>();
    for (const unit of units) for (const index of unit.hookIndexes) owner.set(index, unit);
    const dropped = units.some(unit => !survivingIds.has(unit.hostId));

    const result: SessionRequestMessage[] = [];
    let inserted = continuation === undefined;
    let seenSurvivor = false;
    messages.forEach((message, index) => {
      const unit = owner.get(index);
      if (unit === undefined) {
        // An orphan result in front of the continuation would follow a user message with no call.
        if (dropped && !seenSurvivor && isOrphanTool(messages, index)) return;
        result.push(message);
        return;
      }
      if (!survivingIds.has(unit.hostId)) return;
      seenSurvivor = true;
      if (!inserted && continuation !== undefined) {
        result.push(continuation);
        inserted = true;
      }
      result.push(message);
    });
    if (!inserted && continuation !== undefined) result.push(continuation);
    return result;
  } catch (error) {
    warn('Applying the memory result failed; sending the messages unchanged', error);
    return [...messages];
  }
}

function isOrphanTool(messages: SessionRequestMessage[], index: number): boolean {
  if (roleOf(messages[index]) !== 'tool') return false;
  let before = index - 1;
  while (before >= 0 && roleOf(messages[before]) === 'tool') before -= 1;
  return before < 0 || roleOf(messages[before]) !== 'assistant';
}

function roleOf(message: unknown): unknown {
  return isObject(message) ? message.role : undefined;
}

// An assistant row is one message with its id, then one id-less `tool` message per local result;
// hosted calls keep call and result inside it (core/src/session/runner/to-llm-message.ts). Tool
// messages after an id-less assistant message pass through with it.
function group(messages: SessionRequestMessage[]): Grouping {
  const owners: Grouping['owners'] = [];
  const units: Grouping['units'] = [];
  const byId = new Map<string, number>();
  let assistant: number | undefined;

  messages.forEach((message: unknown, index) => {
    const loose = isObject(message) ? message : {};
    const role = loose.role;
    if (role === 'tool') {
      if (assistant !== undefined) units[assistant]!.indexes.push(index);
      owners.push(assistant);
      return;
    }
    assistant = undefined;
    const id = typeof loose.id === 'string' && loose.id !== '' ? loose.id : undefined;
    let unit = id === undefined ? undefined : byId.get(id);
    // Two roles under one id cannot be one stored row; the first keeps the id.
    if (
      id === undefined ||
      (role !== 'user' && role !== 'assistant') ||
      (unit !== undefined && units[unit]!.role !== role)
    ) {
      owners.push(undefined);
      return;
    }
    if (unit === undefined) {
      unit = units.length;
      units.push({ hostId: id, role, indexes: [] });
      byId.set(id, unit);
    }
    units[unit]!.indexes.push(index);
    owners.push(unit);
    if (role === 'assistant') assistant = unit;
  });
  return { owners, units };
}

// Row `metadata` is copied only onto the message carrying the row id (core/src/session/model-request.ts).
// Known limit: user, synthetic, skill, shell and location rows all arrive as `user` messages, so
// origin `synthetic` is never produced.
function draft(messages: SessionRequestMessage[], entry: Grouping['units'][number]): UnitDraft {
  const members = entry.indexes.map(index => messages[index] as unknown as Loose);
  const metadata = members.map(member => member.metadata).find(isObject);
  const parts = entry.role === 'user' ? userParts(members) : assistantParts(members);
  const checkpoint = entry.role === 'user' && isCheckpoint(plainText(members), metadata);
  return {
    hostId: entry.hostId,
    role: entry.role,
    // persistMessages skips a message with no parts; an empty step boundary keeps it stored.
    parts: parts.length > 0 ? parts : [{ type: 'step-start' }],
    hookIndexes: entry.indexes,
    origin: checkpoint ? 'checkpoint' : entry.role,
    ...(metadata === undefined ? {} : { metadata }),
  };
}

/**
 * The plugin's cursor marks its own checkpoints; others need the checkpoint text and compaction
 * metadata, so a pasted checkpoint stays a user prompt. Known limit: a summary with no metadata
 * counts as a user prompt.
 */
function isCheckpoint(text: string, metadata: Record<string, unknown> | undefined): boolean {
  const own = metadata?.[CHECKPOINT_METADATA_KEY];
  if (typeof own === 'object' && own !== null && typeof (own as { cursor?: unknown }).cursor === 'number') return true;
  return metadata !== undefined && hasCompactionMetadata(metadata) && CHECKPOINT_TEXT.test(text);
}

// Keys a completed compaction carries (core/src/session/compaction.ts, core/src/session/history.ts).
function hasCompactionMetadata(metadata: Record<string, unknown>): boolean {
  return (
    typeof metadata.keepID === 'string' ||
    typeof metadata.recent === 'string' ||
    Array.isArray(metadata.subagents) ||
    Array.isArray(metadata.background)
  );
}

function plainText(members: Loose[]): string {
  return members
    .flatMap(member => contentOf(member))
    .flatMap(part => (part.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
    .join('');
}

function userParts(members: Loose[]): MastraPart[] {
  return members.flatMap(member => contentOf(member)).flatMap(part => textOrMedia(part));
}

// Calls fold with their results in state `result`: a `call` part holds back threshold observation
// (observation-turn/step.ts). Reasoning (`observeReasoning: false`) and provider compaction parts are skipped.
function assistantParts(members: Loose[]): MastraPart[] {
  const assistants = members.filter(member => member.role === 'assistant');
  const results = new Map<string, Loose>();
  for (const member of members) {
    for (const part of contentOf(member)) {
      if (part.type === 'tool-result' && typeof part.id === 'string' && !results.has(part.id)) {
        results.set(part.id, part);
      }
    }
  }

  const called = new Set<string>();
  const parts: MastraPart[] = [];
  for (const part of assistants.flatMap(member => contentOf(member))) {
    if (part.type === 'tool-call' && typeof part.id === 'string' && !called.has(part.id)) {
      called.add(part.id);
      parts.push(invocation(part.id, part, results.get(part.id)));
    } else if (part.type !== 'tool-call' && part.type !== 'tool-result') {
      parts.push(...textOrMedia(part));
    }
  }
  for (const [id, result] of results) {
    if (!called.has(id)) parts.push(invocation(id, undefined, result));
  }
  return parts;
}

function textOrMedia(part: Loose): MastraPart[] {
  if (part.type === 'text') {
    return typeof part.text === 'string' && part.text !== '' ? [{ type: 'text', text: part.text }] : [];
  }
  if (part.type === 'media') {
    const file = mediaFile(part);
    return file === undefined ? [] : [file];
  }
  return [];
}

// Asset sources are `bytes`, `base64`, `url` or `ref` (ai/src/media.ts); a `ref` is a provider handle Mastra cannot read.
function mediaFile(part: Loose): MastraPart | undefined {
  const media = isObject(part.media) ? part.media : undefined;
  const source = isObject(media?.source) ? media.source : undefined;
  if (source === undefined) return undefined;
  const declared = typeof media?.mediaType === 'string' ? media.mediaType : source.mediaType;
  const mimeType = typeof declared === 'string' && declared !== '' ? declared : 'application/octet-stream';
  let data: string | undefined;
  if (source.type === 'base64' && typeof source.data === 'string') data = source.data;
  else if (source.type === 'url' && typeof source.url === 'string') data = source.url;
  else if (source.type === 'bytes' && source.data instanceof Uint8Array)
    data = Buffer.from(source.data).toString('base64');
  return data === undefined ? undefined : { type: 'file', mimeType, data };
}

interface ToolOutcome {
  result: unknown;
  /** Set when the tool failed. */
  errorText?: string;
}

// A call without a result is closed as an error so it never stays open.
function invocation(id: string, call: Loose | undefined, result: Loose | undefined): MastraPart {
  const name = typeof call?.name === 'string' ? call.name : typeof result?.name === 'string' ? result.name : 'unknown';
  const outcome: ToolOutcome =
    result === undefined
      ? { result: 'The tool call has no result.', errorText: 'The tool call has no result.' }
      : toolOutcome(result);
  const providerExecuted = call?.providerExecuted === true || result?.providerExecuted === true;
  return {
    type: 'tool-invocation',
    toolInvocation: {
      state: 'result',
      toolCallId: id,
      toolName: name,
      args: call?.input ?? {},
      result: outcome.result,
      ...(outcome.errorText === undefined ? {} : { isError: true, errorText: outcome.errorText }),
    },
    ...(providerExecuted ? { providerExecuted: true } : {}),
  };
}

// `ToolResultValue` is `text`, `json`, `content` or `error` (ai/src/schema/tools.ts).
function toolOutcome(part: Loose): ToolOutcome {
  const value = isObject(part.result) ? part.result : undefined;
  switch (value?.type) {
    case 'text':
    case 'json':
      return { result: value.value };
    case 'content':
      return { result: contentResult(value.value) };
    case 'error': {
      const failure = value.value;
      const result =
        isObject(failure) && 'content' in failure ? { ...failure, content: contentResult(failure.content) } : failure;
      return { result, errorText: errorText(failure) };
    }
    default:
      return { result: part.result };
  }
}

// A failed local tool is `{ error: { type, message }, content }` (core/src/session/runner/to-llm-message.ts).
function errorText(value: unknown): string {
  if (typeof value === 'string') return value;
  const error = isObject(value) && isObject(value.error) ? value.error : undefined;
  return typeof error?.message === 'string' ? error.message : safeJson(value);
}

// `Tool.Content` items are text or `{ type: 'file', uri, mime }` (schema/src/tool.ts). Inline `data:`
// URIs are cut because the token counter would count the base64 as text.
function contentResult(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const items = value.filter(isObject);
  if (items.length > 0 && items.every(item => item.type === 'text' && typeof item.text === 'string')) {
    return items.map(item => item.text as string).join('\n');
  }
  return items.map(item =>
    item.type === 'file' && typeof item.uri === 'string' && item.uri.startsWith('data:')
      ? { ...item, uri: `${item.uri.slice(0, item.uri.indexOf(',') + 1)}[omitted]` }
      : item,
  );
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function contentOf(message: Loose): Loose[] {
  return Array.isArray(message.content) ? message.content.filter(isObject) : [];
}

function isObject(value: unknown): value is Loose {
  return typeof value === 'object' && value !== null;
}
