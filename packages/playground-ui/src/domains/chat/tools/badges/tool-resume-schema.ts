const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A resume schema as a JSON Schema object: given as one (a suspend payload's) or as its JSON text (core's stored record). */
export function parseResumeSchema(value: unknown): Record<string, unknown> | undefined {
  let schema = value;
  if (typeof value === 'string') {
    try {
      schema = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return isObject(schema) ? schema : undefined;
}

/**
 * The resume schema of a suspended call: its suspend payload's `resumeSchema` when it has one (Code
 * Mode's payload carries its nested tool's), else the one core sends and stores with the suspension.
 */
export function resumeSchemaOf(suspendPayload: unknown, recordSchema: unknown): Record<string, unknown> | undefined {
  const fromPayload = isObject(suspendPayload) ? parseResumeSchema(suspendPayload.resumeSchema) : undefined;
  return fromPayload ?? parseResumeSchema(recordSchema);
}

/** The suspend payload as the question to show, without the schema it carries for the form; nothing when that was all it carried. */
export function withoutResumeSchema(suspendPayload: unknown): unknown {
  if (!isObject(suspendPayload) || !('resumeSchema' in suspendPayload)) return suspendPayload;
  const { resumeSchema: _schema, ...question } = suspendPayload;
  return Object.keys(question).length > 0 ? question : undefined;
}
