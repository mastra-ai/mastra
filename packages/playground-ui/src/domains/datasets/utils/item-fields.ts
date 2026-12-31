import type { DatasetItemToolMock } from '@mastra/client-js';
import { isExpectedTrajectory, isRecord, isToolMock } from './item-payload-guards';
import type { ExpectedTrajectory } from './item-payload-guards';

/** The JSON fields of a dataset item, as the forms edit them. */
export type ItemJsonField =
  | 'input'
  | 'groundTruth'
  | 'expectedTrajectory'
  | 'toolMocks'
  | 'requestContext'
  | 'metadata';

/** Why a field's text cannot be sent, with the field it is about. */
export interface ItemFieldError {
  field: ItemJsonField;
  message: string;
}

/** A field's value, or why its text cannot be sent. A blank field gives no value. */
export type ItemFieldResult<Value> = { value: Value | undefined } | { error: ItemFieldError };

type JsonResult = { ok: true; value: unknown } | { ok: false };

const parseJson = (raw: string): JsonResult => {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
};

const fail = (field: ItemJsonField, message: string) => ({ error: { field, message } });

/** A field holding JSON. Blank gives no value, unless `required`. */
export function parseJsonField(
  field: ItemJsonField,
  raw: string,
  label: string,
  { required = false }: { required?: boolean } = {},
): ItemFieldResult<unknown> {
  if (!raw.trim()) return required ? fail(field, `${label} is required`) : { value: undefined };
  const parsed = parseJson(raw);
  return parsed.ok ? { value: parsed.value } : fail(field, `${label} must be valid JSON`);
}

/** A field holding JSON or plain text: text that parses as JSON is sent as that value, any other text as a string. */
export function parseJsonOrTextField(
  field: ItemJsonField,
  raw: string,
  label: string,
  { required = false }: { required?: boolean } = {},
): ItemFieldResult<unknown> {
  if (!raw.trim()) return required ? fail(field, `${label} is required`) : { value: undefined };
  const parsed = parseJson(raw);
  return { value: parsed.ok ? parsed.value : raw };
}

/** A field holding a JSON object, such as the request context or the metadata. */
export function parseObjectField(
  field: ItemJsonField,
  raw: string,
  label: string,
): ItemFieldResult<Record<string, unknown>> {
  const parsed = parseJsonField(field, raw, label);
  if ('error' in parsed) return parsed;
  if (parsed.value === undefined) return { value: undefined };
  return isRecord(parsed.value) && !Array.isArray(parsed.value)
    ? { value: parsed.value }
    : fail(field, `${label} must be a JSON object`);
}

/** The tool mocks: a JSON array of `{ toolName, args, output }` served in place of running the tools. */
export function parseToolMocksField(raw: string): ItemFieldResult<DatasetItemToolMock[]> {
  const parsed = parseJsonField('toolMocks', raw, 'Tool mocks');
  if ('error' in parsed) return parsed;
  if (parsed.value === undefined) return { value: undefined };
  if (!Array.isArray(parsed.value)) return fail('toolMocks', 'Tool mocks must be a JSON array');
  if (!parsed.value.every(mock => isRecord(mock) && typeof mock.toolName === 'string')) {
    return fail('toolMocks', 'Each tool mock needs a "toolName" string');
  }
  if (!parsed.value.every(isToolMock)) {
    return fail(
      'toolMocks',
      'Each tool mock needs a "toolName" string, an "args" object and an "output", with "matchArgs" set to "strict" or "ignore" if given',
    );
  }
  return { value: parsed.value };
}

/** The expected trajectory, written as JSON. */
export function parseTrajectoryField(raw: string): ItemFieldResult<ExpectedTrajectory> {
  const parsed = parseJsonField('expectedTrajectory', raw, 'Expected trajectory');
  if ('error' in parsed) return parsed;
  if (parsed.value === undefined) return { value: undefined };
  return isExpectedTrajectory(parsed.value)
    ? { value: parsed.value }
    : fail('expectedTrajectory', 'Expected trajectory must be a valid trajectory');
}
