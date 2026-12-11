import { isCheckpoint } from '../host/hook-messages.js';
import { mediaFile, toolOutcome } from '../host/tool-results.js';
import type { ToolOutcome } from '../host/tool-results.js';
import type { ApplyResult, HookMessage, MastraPart, ToUnits, UnitDraft } from './contracts.js';
import { warn } from './log.js';

// Hook messages are typed, but a plugin running before this one can put anything in the list, so
// every read below goes through these loose shapes and nothing assumes a field exists.
type Loose = Record<string, unknown>;

/** The hook messages of one call sorted into units and passthrough, before parts are built. */
interface Grouping {
  /** Index of the unit each hook message belongs to, or `undefined` for passthrough. */
  owners: Array<number | undefined>;
  units: Array<{ hostId: string; role: 'user' | 'assistant'; indexes: number[] }>;
}

/**
 * Converts the messages of one `context` hook call into OM units. A unit is one stored OpenCode
 * row: a user message, or an assistant message together with the id-less tool messages that
 * follow it. Everything else passes through untouched (see src/host/hook-messages.ts for which
 * messages carry ids).
 *
 * A tool message with no assistant message directly before it (only tool messages may sit in
 * between) belongs to no unit and is listed as passthrough. It is not mirrored, because its call
 * is unknown, and {@link applyResult} drops it when it would land in front of the continuation
 * message.
 *
 * Never throws: on an unexpected failure every message becomes passthrough, which leaves the
 * request as OpenCode built it.
 */
export const toUnits: ToUnits = (messages) => {
  try {
    const grouping = group(messages);
    const units = grouping.units.map((entry): UnitDraft => draft(messages, entry));
    const passthrough = grouping.owners.flatMap((owner, index) => (owner === undefined ? [index] : []));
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

    const result: HookMessage[] = [];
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
};

/**
 * Whether the message at `index` is a tool message with no assistant message before it. Only the
 * unowned messages ahead of the first survivor are checked, so this walks a short stretch of the
 * list instead of grouping it again.
 */
function isOrphanTool(messages: HookMessage[], index: number): boolean {
  if (roleOf(messages[index]) !== 'tool') return false;
  let before = index - 1;
  while (before >= 0 && roleOf(messages[before]) === 'tool') before -= 1;
  return before < 0 || roleOf(messages[before]) !== 'assistant';
}

/** The role of a hook message that may not be an object. */
function roleOf(message: unknown): unknown {
  return isObject(message) ? message.role : undefined;
}

/**
 * Assigns every hook message to a unit or to passthrough. Tool messages join the assistant
 * message right before them. When that assistant message has no id, its tool messages pass
 * through with it.
 */
function group(messages: HookMessage[]): Grouping {
  const owners: Grouping['owners'] = [];
  const units: Grouping['units'] = [];
  const byId = new Map<string, number>();
  /** The unit tool messages attach to, or none. */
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
    if (id === undefined || (role !== 'user' && role !== 'assistant') || (unit !== undefined && units[unit]!.role !== role)) {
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
 * parts are opaque provider state and are skipped.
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

/** One folded tool call. A call without a result is closed as an error so it never stays open. */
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

/** The content parts of a hook message, ignoring anything that is not a part object. */
function contentOf(message: Loose): Loose[] {
  return Array.isArray(message.content) ? message.content.filter(isObject) : [];
}

/** Whether `value` is a non-null object. */
function isObject(value: unknown): value is Loose {
  return typeof value === 'object' && value !== null;
}
