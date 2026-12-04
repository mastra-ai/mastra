/**
 * A resume prompt for any suspended tool without a dedicated one (ask_user, request_access and
 * submit_plan have their own): it shows what the tool is waiting for and builds the answer from the
 * tool's resume schema, then resumes it through `respondToToolSuspension`, as ask_user does.
 */
import { AskQuestionInlineComponent } from '../components/ask-question-inline.js';
import { parseCodeModeSuspension, toSingleLine } from '../components/code-mode-result.js';
import { theme } from '../theme.js';

import { processNextInlineQuestion } from './prompts.js';
import { keepToolRowForResume } from './tool.js';
import type { EventHandlerContext } from './types.js';

type Scalar = string | number | boolean;

export interface ResumeField {
  name: string;
  kind: 'string' | 'number' | 'integer' | 'boolean' | 'enum';
  /** The allowed values of an `enum` field. */
  values?: Scalar[];
  required: boolean;
  description?: string;
}

/** One input per top-level property for simple object schemas; a JSON text input for anything else. */
export type ResumeForm = { kind: 'fields'; fields: ResumeField[] } | { kind: 'json'; schema?: Record<string, unknown> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isScalar(value: unknown): value is Scalar {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function asSchemaObject(schema: unknown): Record<string, unknown> | undefined {
  if (typeof schema === 'string') {
    try {
      schema = JSON.parse(schema);
    } catch {
      return undefined;
    }
  }
  return isRecord(schema) ? schema : undefined;
}

/**
 * The resume schema to build the form from: the one inside the payload (Code Mode forwards its nested
 * tool's schema there, as an object), else the event's own (a JSON string).
 */
export function resolveResumeSchema(
  suspendPayload: unknown,
  eventResumeSchema: unknown,
): Record<string, unknown> | undefined {
  const fromPayload = isRecord(suspendPayload) ? asSchemaObject(suspendPayload.resumeSchema) : undefined;
  return fromPayload ?? asSchemaObject(eventResumeSchema);
}

function fieldKind(property: Record<string, unknown>): Pick<ResumeField, 'kind' | 'values'> | undefined {
  if (Array.isArray(property.enum)) {
    const values = property.enum.filter(value => value !== null);
    return values.length > 0 && values.every(isScalar) ? { kind: 'enum', values } : undefined;
  }
  // `["string", "null"]` (a nullable field) counts as its one non-null type.
  const types = (Array.isArray(property.type) ? property.type : [property.type]).filter(type => type !== 'null');
  if (types.length !== 1) return undefined;
  const [type] = types;
  if (type === 'string' || type === 'number' || type === 'integer') return { kind: type };
  if (type === 'boolean') return { kind: 'boolean', values: [true, false] };
  return undefined;
}

export function getResumeForm(schema: Record<string, unknown> | undefined): ResumeForm {
  const properties = schema?.properties;
  if (!schema || (schema.type !== undefined && schema.type !== 'object') || !isRecord(properties)) {
    return { kind: 'json', schema };
  }
  const entries = Object.entries(properties);
  if (entries.length === 0) return { kind: 'json', schema };
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const fields: ResumeField[] = [];
  for (const [name, property] of entries) {
    const kind = isRecord(property) ? fieldKind(property) : undefined;
    // One field the inputs cannot express (nested object, array, union) sends the whole answer to JSON.
    if (!kind) return { kind: 'json', schema };
    fields.push({
      name,
      ...kind,
      required: required.has(name),
      description:
        typeof (property as Record<string, unknown>).description === 'string'
          ? ((property as Record<string, unknown>).description as string)
          : undefined,
    });
  }
  return { kind: 'fields', fields };
}

/** Reads one answer into the field's value: `{ value }`, `{ omit }` for a skipped optional field, or `{ error }`. */
export function parseFieldAnswer(
  field: ResumeField,
  answer: string,
): { value: unknown } | { omit: true } | { error: string } {
  const text = answer.trim();
  if (!text) return field.required ? { error: `${field.name} is required` } : { omit: true };
  switch (field.kind) {
    case 'string':
      return { value: answer };
    case 'number':
    case 'integer': {
      const value = Number(text);
      if (!Number.isFinite(value)) return { error: `${field.name} must be a number` };
      if (field.kind === 'integer' && !Number.isInteger(value))
        return { error: `${field.name} must be a whole number` };
      return { value };
    }
    case 'boolean':
    case 'enum': {
      const match = field.values?.find(value => String(value) === text);
      return match === undefined
        ? { error: `${field.name} must be one of ${field.values?.join(', ')}` }
        : { value: match };
    }
  }
}

export function parseJsonAnswer(answer: string): { value: unknown } | { error: string } {
  try {
    return { value: JSON.parse(answer) };
  } catch (error) {
    return { error: `Not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
}

const PAYLOAD_MAX_LINES = 8;
const PAYLOAD_MAX_CHARS = 200;

function clip(text: string): string {
  const line = toSingleLine(text);
  return line.length > PAYLOAD_MAX_CHARS ? `${line.slice(0, PAYLOAD_MAX_CHARS)}…` : line;
}

function formatPayloadLines(payload: unknown): string[] {
  if (payload === undefined || payload === null) return [];
  if (typeof payload === 'string') return payload.split('\n').slice(0, PAYLOAD_MAX_LINES).map(clip);
  if (!isRecord(payload)) return [clip(JSON.stringify(payload) ?? String(payload))];
  const lines = Object.entries(payload)
    .filter(([key, value]) => key !== 'resumeSchema' && value !== undefined)
    .map(([key, value]) => clip(`${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`));
  return lines.length > PAYLOAD_MAX_LINES
    ? [...lines.slice(0, PAYLOAD_MAX_LINES), `… ${lines.length - PAYLOAD_MAX_LINES} more`]
    : lines;
}

/**
 * What the prompt says the tool waits for. For a Code Mode call the waiting tool is the nested one,
 * and its own payload (e.g. its question) is what matters, not the Code Mode envelope.
 */
export function describeSuspension(toolName: string, suspendPayload: unknown): string[] {
  const codeMode = parseCodeModeSuspension(suspendPayload);
  if (codeMode) {
    const inner = isRecord(suspendPayload) ? suspendPayload.suspendPayload : undefined;
    return [
      `${toSingleLine(codeMode.call.tool)} is waiting for input ${theme.fg('dim', `(in ${toSingleLine(toolName)})`)}`,
      ...formatPayloadLines(inner),
    ];
  }
  return [`${toSingleLine(toolName)} is waiting for input`, ...formatPayloadLines(suspendPayload)];
}

function fieldLabel(field: ResumeField): string {
  const optional = field.required ? '' : theme.fg('dim', ' (optional)');
  const type = field.kind === 'enum' || field.kind === 'boolean' ? '' : theme.fg('dim', ` (${field.kind})`);
  const description = field.description ? theme.fg('dim', `: ${toSingleLine(field.description)}`) : '';
  return `${field.name}${type}${optional}${description}`;
}

/**
 * Shows the prompt and resumes the tool with the answer. Like ask_user it holds the shared inline
 * question slot (typed input goes to the prompt, not to the chat as a steer) and resolves once
 * answered, cancelled, or retracted because the suspension was cancelled.
 *
 * Esc stops the run, as Ctrl+C does: a tool's resume schema has no generic "skipped" value the way
 * ask_user's free text does, and resuming without data would only suspend it again.
 */
export function handleGenericSuspension(
  ctx: EventHandlerContext,
  toolCallId: string,
  toolName: string,
  suspendPayload: unknown,
  eventResumeSchema?: unknown,
): Promise<void> {
  const { state } = ctx;
  const form = getResumeForm(resolveResumeSchema(suspendPayload, eventResumeSchema));
  const header = describeSuspension(toolName, suspendPayload);
  // Taken now: the parked run's end clears pending rows before the answer resumes the call.
  const row = state.pendingTools.get(toolCallId);

  return new Promise(resolve => {
    let done = false;
    let current: AskQuestionInlineComponent | undefined;

    const release = () => {
      if (current && state.activeInlineQuestion === current) {
        state.activeInlineQuestion = undefined;
        processNextInlineQuestion(state);
      }
      current = undefined;
      state.ui.requestRender();
    };
    const finish = () => {
      if (done) return;
      done = true;
      unsubscribeCancel();
      resolve();
    };
    const unsubscribeCancel =
      state.session.subscribe?.(event => {
        if (event.type !== 'tool_suspension_cancelled' || event.toolCallId !== toolCallId || done) return;
        current?.dismiss();
        release();
        finish();
      }) ?? (() => {});

    const submit = (resumeData: unknown) => {
      release();
      finish();
      // The answered call runs on: stop drawing it as waiting, and let its result reach the row.
      row?.setCodeModePause?.(undefined);
      keepToolRowForResume(toolCallId, row);
      void Promise.resolve(state.session.respondToToolSuspension({ toolCallId, resumeData })).catch(error =>
        ctx.showError(`Failed to resume ${toolName}: ${error instanceof Error ? error.message : String(error)}`),
      );
    };
    const cancel = () => {
      release();
      finish();
      state.userInitiatedAbort = true;
      state.session.abort();
    };

    const show = (
      question: string,
      options: { values?: Scalar[]; multiline?: boolean; retry?: boolean },
      onAnswer: (a: string) => void,
    ) => {
      // A rejected answer is asked again in place rather than leaving the bad answer in the chat.
      if (options.retry && current) state.chatContainer.removeChild(current);
      const component = new AskQuestionInlineComponent(
        {
          question,
          options: options.values?.map(value => ({ label: String(value) })),
          allowCustomResponse: false,
          allowEmptyInput: true,
          multiline: options.multiline,
          escapeLabel: 'cancel the run',
          onSubmit: onAnswer,
          onCancel: cancel,
        },
        state.ui,
      );
      current = component;
      state.activeInlineQuestion = component;
      state.chatContainer.addChild(component);
      component.focused = true;
      state.ui.requestRender();
    };

    const withError = (lines: string[], error?: string) =>
      [...lines, ...(error ? [theme.fg('error', error)] : [])].join('\n');

    const askJson = (error?: string) => {
      const schemaHint =
        form.kind === 'json' && form.schema ? [theme.fg('dim', clip(`schema: ${JSON.stringify(form.schema)}`))] : [];
      show(
        withError([...header, '', 'Resume data (JSON)', ...schemaHint], error),
        { multiline: true, retry: !!error },
        answer => {
          const parsed = parseJsonAnswer(answer);
          if ('error' in parsed) askJson(parsed.error);
          else submit(parsed.value);
        },
      );
    };

    const values: Record<string, unknown> = {};
    const askField = (fields: ResumeField[], index: number, error?: string) => {
      const field = fields[index]!;
      // The first prompt carries what the tool is waiting for; the next ones only their field.
      const lines = index === 0 ? [...header, '', fieldLabel(field)] : [fieldLabel(field)];
      show(withError(lines, error), { values: field.values, retry: !!error }, answer => {
        const parsed = parseFieldAnswer(field, answer);
        if ('error' in parsed) return askField(fields, index, parsed.error);
        if ('value' in parsed) values[field.name] = parsed.value;
        if (index + 1 < fields.length) askField(fields, index + 1);
        else submit(values);
      });
    };

    const activate = () => {
      if (done) {
        processNextInlineQuestion(state);
        return;
      }
      if (form.kind === 'fields') askField(form.fields, 0);
      else askJson();
    };

    if (state.activeInlineQuestion) state.pendingInlineQuestions.push(activate);
    else activate();
  });
}
