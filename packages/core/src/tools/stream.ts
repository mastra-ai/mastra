import { WritableStream } from 'node:stream/web';
import { toPersistedErrorIdentity } from '../error';
import type { DataChunkType } from '../stream/types';
import type { OutputWriter } from '../workflows';

export class ToolStream extends WritableStream<unknown> {
  private prefix: string;
  private callId: string;
  private name: string;
  private runId: string;
  private writeFn?: OutputWriter;

  constructor(
    {
      prefix,
      callId,
      name,
      runId,
    }: {
      prefix: string;
      callId: string;
      name: string;
      runId: string;
    },
    writeFn?: OutputWriter,
  ) {
    super({
      async write(chunk: any) {
        await getInstance()._write(chunk);
      },
    });

    const self = this;
    function getInstance() {
      return self;
    }

    this.prefix = prefix;
    this.callId = callId;
    this.name = name;
    this.runId = runId;
    this.writeFn = writeFn;
  }

  private async _write(data: any) {
    if (this.writeFn) {
      await this.writeFn({
        type: `${this.prefix}-output`,
        runId: this.runId,
        from: 'USER',
        payload: {
          output: withPublicErrors(data),
          ...(this.prefix === 'workflow-step'
            ? {
                runId: this.runId,
                stepName: this.name,
              }
            : {
                [`${this.prefix}CallId`]: this.callId,
                [`${this.prefix}Name`]: this.name,
              }),
        },
      });
    }
  }

  async write(data: any) {
    await this._write(data);
  }

  async custom<T extends { type: string }>(data: T extends { type: `data-${string}` } ? DataChunkType : T) {
    if (this.writeFn) {
      await this.writeFn(data);
    }
  }
}

/**
 * A tool's writer also forwards a sub-agent's or nested workflow's chunks. The `tool-output` carrying them
 * is a copy that fans out to clients, thread subscribers and, on a durable run, other processes as JSON,
 * so a live error in it leaves in its public form (`toPersistedErrorIdentity`): a provider error otherwise
 * carries the whole model request. Only an `Error` is rewritten, so a tool's own plain value is written as
 * is, whatever its shape. The value itself is never mutated.
 */
function withPublicErrors(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  const { payload } = value as { payload?: unknown };
  if (!payload || typeof payload !== 'object') return value;
  let publicPayload = withPublicError(payload as Record<string, unknown>);
  // A failed workflow's finish keeps its error in `metadata`.
  publicPayload = withField(publicPayload, 'metadata', withPublicError(publicPayload.metadata));
  // A finish keeps each step's failed tool calls in `output.steps[].content[]`.
  publicPayload = withField(publicPayload, 'output', withPublicStepErrors(publicPayload.output));
  return publicPayload === payload ? value : { ...value, payload: publicPayload };
}

function withPublicError<T>(holder: T): T {
  if (!holder || typeof holder !== 'object') return holder;
  const { error } = holder as { error?: unknown };
  return error instanceof Error ? { ...holder, error: toPersistedErrorIdentity(error) } : holder;
}

function withPublicStepErrors(output: unknown): unknown {
  const steps = (output as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(steps)) return output;
  let changed = false;
  const publicSteps = steps.map(step => {
    const content = (step as { content?: unknown } | null)?.content;
    if (!Array.isArray(content)) return step;
    const publicContent = content.map(part => withPublicError(part));
    if (publicContent.every((part, index) => part === content[index])) return step;
    changed = true;
    return { ...step, content: publicContent };
  });
  return changed ? { ...(output as object), steps: publicSteps } : output;
}

function withField(holder: Record<string, unknown>, field: string, value: unknown): Record<string, unknown> {
  return value === holder[field] ? holder : { ...holder, [field]: value };
}
