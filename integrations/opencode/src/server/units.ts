import { isCheckpoint } from '../host/hook-messages.js';
import type { ApplyResult, HookMessage, MastraPart, ToUnits, UnitDraft } from './contracts.js';
import { warn } from './log.js';

// Hook messages are typed, but a plugin running before this one can put anything in the list, so
// every read below goes through these loose shapes and nothing assumes a field exists.
type Loose = Record<string, unknown>;

/** How one hook message was placed. */
type Slot =
  | { kind: 'unit'; unit: number }
  /** Not part of any unit. `orphan` marks a tool message with no assistant message before it. */
  | { kind: 'passthrough'; orphan: boolean };

interface Grouping {
  slots: Slot[];
  units: Array<{ hostId: string; role: 'user' | 'assistant'; indexes: number[] }>;
}

/**
 * Converts the messages of one `context` hook call into OM units. A unit is one stored OpenCode
 * row: a user message, or an assistant message together with the id-less tool messages that
 * follow it. Everything else passes through untouched.
 *
 * A tool message with no assistant message directly before it (only tool messages may sit in
 * between) belongs to no unit and is listed as passthrough. OpenCode never sends one; it can only
 * come from another plugin editing the list. It is not mirrored, because its call is unknown, and
 * {@link applyResult} drops it when it would land in front of the continuation message.
 *
 * Never throws: on an unexpected failure every message becomes passthrough, which leaves the
 * request as OpenCode built it.
 */
export const toUnits: ToUnits = (messages) => {
  try {
    const grouping = group(messages);
    const units = grouping.units.map((entry): UnitDraft => draft(messages, entry));
    const passthrough = grouping.slots.flatMap((slot, index) => (slot.kind === 'passthrough' ? [index] : []));
    return { units, passthrough };
  } catch (error) {
    warn('Converting hook messages to units failed; passing them through', error);
    return { units: [], passthrough: messages.map((_, index) => index) };
  }
};

/**
 * Builds the message list OpenCode sends after OM decided which units stay. Passthrough messages
 * and surviving units keep their original order; a unit is kept or dropped whole, so a tool call
 * never loses its result. The continuation message goes directly before the first surviving unit,
 * or at the end when no unit survives.
 *
 * Never throws: on an unexpected failure it returns the messages unchanged.
 */
export const applyResult: ApplyResult = (messages, { units, survivingIds, continuation }) => {
  try {
    const owner = new Map<number, UnitDraft>();
    for (const unit of units) for (const index of unit.hookIndexes) owner.set(index, unit);
    const dropped = units.some((unit) => !survivingIds.has(unit.hostId));
    const orphans = dropped ? orphanIndexes(messages) : new Set<number>();

    const result: HookMessage[] = [];
    let inserted = continuation === undefined;
    let seenSurvivor = false;
    messages.forEach((message, index) => {
      const unit = owner.get(index);
      if (unit === undefined) {
        // An orphan result in front of the continuation would follow a user message with no call.
        if (!seenSurvivor && orphans.has(index)) return;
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
};

/** Indexes of tool messages that belong to no assistant message. */
function orphanIndexes(messages: HookMessage[]): Set<number> {
  const { slots } = group(messages);
  return new Set(slots.flatMap((slot, index) => (slot.kind === 'passthrough' && slot.orphan ? [index] : [])));
}

/**
 * Assigns every hook message to a unit or to passthrough. Tool messages join the assistant
 * message right before them. When that assistant message has no id (OpenCode's max-steps notice,
 * a replayed native compaction window), its tool messages pass through with it.
 */
function group(messages: HookMessage[]): Grouping {
  const slots: Slot[] = [];
  const units: Grouping['units'] = [];
  const byId = new Map<string, number>();
  /** The assistant group tool messages attach to: a unit index, `passthrough`, or none. */
  let assistant: number | 'passthrough' | undefined;

  messages.forEach((message: unknown, index) => {
    const loose = isObject(message) ? message : {};
    const role = loose.role;
    if (role === 'tool') {
      if (typeof assistant === 'number') {
        units[assistant]!.indexes.push(index);
        slots.push({ kind: 'unit', unit: assistant });
      } else {
        slots.push({ kind: 'passthrough', orphan: assistant === undefined });
      }
      return;
    }
    const id = typeof loose.id === 'string' && loose.id !== '' ? loose.id : undefined;
    if ((role !== 'user' && role !== 'assistant') || id === undefined) {
      slots.push({ kind: 'passthrough', orphan: false });
      assistant = role === 'assistant' ? 'passthrough' : undefined;
      return;
    }
    let unit = byId.get(id);
    if (unit !== undefined && units[unit]!.role !== role) {
      // Two roles under one id cannot be one stored row; keep the first and leave this one alone.
      slots.push({ kind: 'passthrough', orphan: false });
      assistant = undefined;
      return;
    }
    if (unit === undefined) {
      unit = units.length;
      units.push({ hostId: id, role, indexes: [] });
      byId.set(id, unit);
    }
    units[unit]!.indexes.push(index);
    slots.push({ kind: 'unit', unit });
    assistant = role === 'assistant' ? unit : undefined;
  });
  return { slots, units };
}

/** Builds the draft of one grouped unit. */
function draft(messages: HookMessage[], entry: Grouping['units'][number]): UnitDraft {
  const members = entry.indexes.map((index) => messages[index] as unknown as Loose);
  const metadata = members.map((member) => member.metadata).find(isObject);
  const parts = entry.role === 'user' ? userParts(members) : assistantParts(members);
  const checkpoint = entry.role === 'user' && isCheckpoint(plainText(members), metadata);
  return {
    hostId: entry.hostId,
    role: entry.role,
    // persistMessages skips a message with no parts, which would leave the unit unmirrored and
    // dropped from every request. A step boundary carries no content and keeps it stored.
    parts: parts.length > 0 ? parts : [{ type: 'step-start' }],
    hookIndexes: entry.indexes,
    origin: checkpoint ? 'checkpoint' : entry.role,
    ...(metadata === undefined ? {} : { metadata }),
  };
}

/** Text of a user unit's text parts, to recognise a checkpoint. */
function plainText(members: Loose[]): string {
  return members
    .flatMap((member) => contentOf(member))
    .flatMap((part) => (part.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
    .join('');
}

/** Parts of a user unit: text and media. */
function userParts(members: Loose[]): MastraPart[] {
  return members.flatMap((member) => contentOf(member)).flatMap((part) => textOrMedia(part));
}

/**
 * Parts of an assistant unit. Each tool call is folded with its result into one `tool-invocation`
 * in state `result`, so OM never sees a call left in state `call`, which would hold back threshold
 * observation (packages/memory/src/processors/observational-memory/observation-turn/step.ts).
 * Reasoning is skipped because the preset sets `observeReasoning: false`. Provider compaction
 * parts are skipped: they are opaque provider state, not conversation.
 */
function assistantParts(members: Loose[]): MastraPart[] {
  const assistants = members.filter((member) => member.role === 'assistant');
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
  for (const part of assistants.flatMap((member) => contentOf(member))) {
    if (part.type === 'tool-call' && typeof part.id === 'string' && !called.has(part.id)) {
      called.add(part.id);
      parts.push(invocation(part.id, part, results.get(part.id)));
    } else if (part.type !== 'tool-call' && part.type !== 'tool-result') {
      parts.push(...textOrMedia(part));
    }
  }
  // A result whose call is missing still records what the tool returned.
  for (const [id, result] of results) {
    if (!called.has(id)) parts.push(invocation(id, undefined, result));
  }
  return parts;
}

/** A text part, or a media part mapped to a Mastra `file` part; anything else maps to nothing. */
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

/**
 * Maps an OpenCode media part to a Mastra `file` part. A `ref` source is a provider-side handle
 * with no bytes or URL Mastra could read, so it maps to nothing.
 */
function mediaFile(part: Loose): MastraPart | undefined {
  const media = isObject(part.media) ? part.media : undefined;
  const source = isObject(media?.source) ? media.source : undefined;
  if (source === undefined) return undefined;
  const declared = typeof media?.mediaType === 'string' ? media.mediaType : source.mediaType;
  const mimeType = typeof declared === 'string' && declared !== '' ? declared : 'application/octet-stream';
  let data: string | undefined;
  if (source.type === 'base64' && typeof source.data === 'string') data = source.data;
  else if (source.type === 'url' && typeof source.url === 'string') data = source.url;
  else if (source.type === 'bytes' && source.data instanceof Uint8Array) data = Buffer.from(source.data).toString('base64');
  return data === undefined ? undefined : { type: 'file', mimeType, data };
}

/** One folded tool call. A call without a result is closed as an error so it never stays open. */
function invocation(id: string, call: Loose | undefined, result: Loose | undefined): MastraPart {
  const name = typeof call?.name === 'string' ? call.name : typeof result?.name === 'string' ? result.name : 'unknown';
  const outcome: Outcome =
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

/** A folded result; `errorText` is set when the tool failed. */
interface Outcome {
  result: unknown;
  errorText?: string;
}

/** What a tool returned, from an OpenCode `ToolResultValue` (packages/ai/src/schema/tools.ts). */
function toolOutcome(part: Loose): Outcome {
  const value = isObject(part.result) ? part.result : undefined;
  switch (value?.type) {
    case 'text':
    case 'json':
      return { result: value.value };
    case 'content':
      return { result: contentResult(value.value) };
    case 'error': {
      const failure = isObject(value.value) ? { ...value.value, content: contentResult(value.value.content) } : value.value;
      return { result: failure, errorText: errorText(value.value) };
    }
    default:
      return { result: part.result };
  }
}

/**
 * The message of an error result. OpenCode stores `{ error: { type, message }, content }` for a
 * failed local tool (packages/core/src/session/runner/to-llm-message.ts, `toolResult`).
 */
function errorText(value: unknown): string {
  if (typeof value === 'string') return value;
  const error = isObject(value) && isObject(value.error) ? value.error : undefined;
  return typeof error?.message === 'string' ? error.message : safeJson(value);
}

/**
 * A tool's content list. Text-only content becomes one string, which is how the Observer reads
 * most results. Inline `data:` URIs are cut down to their media type: the token counter would
 * count the base64 payload as text and trigger observation on a single screenshot.
 */
function contentResult(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const items = value.filter(isObject);
  if (items.length > 0 && items.every((item) => item.type === 'text' && typeof item.text === 'string')) {
    return items.map((item) => item.text as string).join('\n');
  }
  return items.map((item) =>
    item.type === 'file' && typeof item.uri === 'string' && item.uri.startsWith('data:')
      ? { ...item, uri: `${item.uri.slice(0, item.uri.indexOf(',') + 1)}[omitted]` }
      : item,
  );
}

/** The content parts of a hook message, ignoring anything that is not a part object. */
function contentOf(message: Loose): Loose[] {
  return Array.isArray(message.content) ? message.content.filter(isObject) : [];
}

/** JSON text of a value that may not be serialisable. */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Whether `value` is a non-null object. */
function isObject(value: unknown): value is Loose {
  return typeof value === 'object' && value !== null;
}
