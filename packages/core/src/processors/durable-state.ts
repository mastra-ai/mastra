import { ErrorCategory, ErrorDomain, MastraError } from '../error';
import type { ProcessorState } from './runner';

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function notJson(processorId: string, path: string, value: unknown): MastraError {
  const kind =
    value === undefined
      ? 'undefined'
      : typeof value === 'number'
        ? String(value)
        : typeof value === 'object'
          ? (value?.constructor?.name ?? 'object')
          : typeof value;
  return new MastraError({
    id: 'PROCESSOR_DURABLE_STATE_NOT_JSON',
    domain: ErrorDomain.AGENT,
    category: ErrorCategory.USER,
    text:
      `Processor "${processorId}" put a value of type ${kind} in durableState at "${path}". durableState ` +
      `holds JSON values only (plain objects, arrays, strings, finite numbers, booleans and null), because ` +
      `durable runs save it to storage. Keep other values in state.`,
    details: { processorId, path, kind },
  });
}

function checkJson(processorId: string, path: string, value: unknown): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return;
    throw notJson(processorId, path, value);
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) checkJson(processorId, `${path}[${index}]`, value[index]);
    return;
  }
  if (typeof value === 'object' && isPlainObject(value)) {
    for (const [key, each] of Object.entries(value)) {
      // Storage drops a key set to undefined, like a deleted one.
      if (each !== undefined) checkJson(processorId, `${path}.${key}`, each);
    }
    return;
  }
  throw notJson(processorId, path, value);
}

/**
 * Throws when a processor holds a value in `durableState` that storage can't keep. Durable runs check
 * when they save it, other runs when a model step ends, so a processor fails the same way on every engine.
 */
export function checkDurableStates(processorStates: Map<string, ProcessorState> | undefined): void {
  for (const [processorId, state] of processorStates ?? []) checkJson(processorId, 'durableState', state.durableState);
}

function frozenCopy(value: unknown): unknown {
  if (Array.isArray(value)) return Object.freeze(value.map(frozenCopy));
  if (value && typeof value === 'object' && isPlainObject(value)) {
    return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, each]) => [key, frozenCopy(each)])));
  }
  return value;
}

/** A frozen copy of `durableState`, for methods whose writes no step saves. Writing to it throws. */
export function readOnlyDurableState(durableState: Record<string, unknown>): Readonly<Record<string, unknown>> {
  return frozenCopy(durableState) as Readonly<Record<string, unknown>>;
}
