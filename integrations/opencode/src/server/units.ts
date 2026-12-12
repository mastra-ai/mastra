import { isCheckpoint } from '../host/hook-messages.js';
import { mediaFile, toolOutcome } from '../host/tool-results.js';
import type { ToolOutcome } from '../host/tool-results.js';
import type { ApplyResult, HookMessage, MastraPart, ToUnits, UnitDraft } from './contracts.js';
import { warn } from './log.js';

// Another plugin can put anything in the list, so nothing assumes a field exists.
type Loose = Record<string, unknown>;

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
export const toUnits: ToUnits = messages => {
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
 * Keeps passthrough messages and surviving units in order, never splitting a unit, and puts the
 * continuation before the first surviving unit (or last). Never throws; on failure returns the input.
 */
export const applyResult: ApplyResult = (messages, { units, survivingIds, continuation }) => {
  try {
    const owner = new Map<number, UnitDraft>();
    for (const unit of units) for (const index of unit.hookIndexes) owner.set(index, unit);
    const dropped = units.some(unit => !survivingIds.has(unit.hostId));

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

function isOrphanTool(messages: HookMessage[], index: number): boolean {
  if (roleOf(messages[index]) !== 'tool') return false;
  let before = index - 1;
  while (before >= 0 && roleOf(messages[before]) === 'tool') before -= 1;
  return before < 0 || roleOf(messages[before]) !== 'assistant';
}

function roleOf(message: unknown): unknown {
  return isObject(message) ? message.role : undefined;
}

// Tool messages after an id-less assistant message pass through with it.
function group(messages: HookMessage[]): Grouping {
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

function draft(messages: HookMessage[], entry: Grouping['units'][number]): UnitDraft {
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

function contentOf(message: Loose): Loose[] {
  return Array.isArray(message.content) ? message.content.filter(isObject) : [];
}

function isObject(value: unknown): value is Loose {
  return typeof value === 'object' && value !== null;
}
