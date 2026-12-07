import type { Mastra } from '@mastra/core';
import type { TracingContext } from '@mastra/core/observability';
import type { RequestContext } from '@mastra/core/request-context';
import { parse, postprocess, preprocess } from 'micromark';
import { z } from 'zod';
import { recordProtectedAction } from '../observability.ts';
import {
  checkCriticalAdmission,
  protectedStopSchema,
  type CriticalAdmission,
  type ProtectedStop,
} from './critical-control.ts';
import { getPostHogCriticalProvider } from './posthog.ts';
import { createFlagRequestContext } from './request-context.ts';
import type { FlagSnapshot, FlagSubject } from './resolver.ts';

export { protectedStopSchema, type ProtectedStop } from './critical-control.ts';
export type ProtectedAction = 'document-analysis' | 'workflow-response';
export const supportWorkflowIds = { stable: 'support-workflow-stable', beta: 'support-workflow-beta' } as const;
export const supportWorkflowIdSchema = z.enum([supportWorkflowIds.stable, supportWorkflowIds.beta]);

/** Converts a denied or uncertain permit into the public stop result. */
export function stoppedBy(admission: CriticalAdmission): ProtectedStop {
  return protectedStopSchema.parse({
    status: 'stopped',
    code: admission.reason === 'kill-switch-active' ? 'kill-switch-active' : 'kill-switch-unavailable',
    reason: admission.reason,
  });
}

// Each generation owns its subject and latch. Neither JSON nor a trusted flag snapshot
// alone can authorize an operation; a second tool attempt cannot clear a stop.
const authorities = new WeakMap<
  object,
  {
    subject: FlagSubject;
    stopped?: ProtectedStop;
    pending?: Promise<void>;
    workflowId?: z.infer<typeof supportWorkflowIdSchema>;
  }
>();
/** Binds a trusted snapshot and, when supplied, server-owned subject authority to a generation. */
export function createProtectedActionContext(
  snapshot: FlagSnapshot,
  subject?: FlagSubject,
  workflowId?: z.infer<typeof supportWorkflowIdSchema>,
) {
  const context = createFlagRequestContext(snapshot);
  if (subject) {
    const reference = {};
    authorities.set(reference, {
      workflowId,
      subject: Object.freeze({
        ...subject,
        personProperties: subject.personProperties ? Object.freeze({ ...subject.personProperties }) : undefined,
        organizationProperties: subject.organizationProperties
          ? Object.freeze({ ...subject.organizationProperties })
          : undefined,
      }),
    });
    context.set('protectedActionAuthority', reference);
  }
  return context;
}

/** Rechecks the live permit immediately before a protected operation. */
export async function checkProtectedAction(subject: FlagSubject, signal?: AbortSignal): Promise<CriticalAdmission> {
  const result = await checkCriticalAdmission(getPostHogCriticalProvider(), subject, undefined, undefined, signal);
  return Object.freeze({ ...result, boundary: 'checkpoint' });
}

function getAuthority(context: Pick<RequestContext, 'getRaw'>) {
  const reference = context.getRaw('protectedActionAuthority');
  return typeof reference === 'object' && reference !== null ? authorities.get(reference) : undefined;
}

/** Reads the stop latched by a protected tool during this generation. */
export function protectedStopFor(context: Pick<RequestContext, 'getRaw'>): ProtectedStop | undefined {
  return getAuthority(context)?.stopped;
}

export function protectedWorkflowFor(context: Pick<RequestContext, 'getRaw'>) {
  return getAuthority(context)?.workflowId;
}

function linesOutsideCodeBlocks(document: string): string[] {
  // Skip blank boundary lines while retaining the first content line's indentation.
  const markdown = document.trimEnd().replace(/^(?:[ \t]*(?:\r\n?|\n))+/, '');
  const events = postprocess(
    parse()
      .document()
      .write(preprocess()(markdown, undefined, true)),
  );
  const codeLines = new Set<number>();
  for (const [event, token] of events) {
    if (event !== 'enter' || (token.type !== 'codeFenced' && token.type !== 'codeIndented')) continue;
    // The exclusive end can point to the start of the next line when a containing block ends.
    const lastLine = token.end.column === 1 ? token.end.line - 1 : token.end.line;
    for (let line = token.start.line; line <= lastLine; line++) codeLines.add(line);
  }
  return markdown.split(/\r\n?|\n/).filter((_, index) => !codeLines.has(index + 1));
}

/**
 * Serializes document actions within a generation and checks the live permit before extracting
 * headings, tasks and word count.
 */
export async function runDocumentAnalysis(
  context: Pick<RequestContext, 'getRaw'>,
  document: string,
  signal?: AbortSignal,
  mastra?: Pick<Mastra, 'observability'>,
  tracingContext?: TracingContext,
) {
  const authority = getAuthority(context);
  if (!authority) throw new Error('A trusted action subject is required.');
  const previous = authority.pending;
  let release!: () => void;
  authority.pending = new Promise<void>(resolve => {
    release = resolve;
  });
  await previous;
  try {
    if (authority.stopped) return authority.stopped;
    let admission = await checkProtectedAction(authority.subject, signal);
    if (signal?.aborted && admission.outcome === 'allowed') {
      admission = { ...admission, outcome: 'uncertain', reason: 'cancelled' };
    }
    if (admission.outcome !== 'allowed') {
      authority.stopped = stoppedBy(admission);
      recordProtectedAction(mastra, admission, 'document-analysis', authority.workflowId, tracingContext);
      return authority.stopped;
    }
    // The controlled action is synchronous: permission is consumed without another await.
    const lines = linesOutsideCodeBlocks(document);
    const result = {
      wordCount: document.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu)?.length ?? 0,
      headings: lines.flatMap(line => line.match(/^\s{0,3}#{1,6}[ \t]+(.+)$/)?.[1]?.trim() || []),
      actionItems: lines.flatMap(line => line.match(/^\s*[-*+]\s+\[ \]\s+(.+)$/)?.[1]?.trim() || []),
    };
    recordProtectedAction(mastra, admission, 'document-analysis', authority.workflowId, tracingContext);
    return result;
  } finally {
    release();
  }
}
