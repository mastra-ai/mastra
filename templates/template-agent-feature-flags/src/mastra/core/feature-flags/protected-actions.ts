import type { Mastra } from '@mastra/core';
import type { TracingContext } from '@mastra/core/observability';
import type { RequestContext } from '@mastra/core/request-context';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmTaskListItemFromMarkdown } from 'mdast-util-gfm-task-list-item';
import { gfmTaskListItem } from 'micromark-extension-gfm-task-list-item';
import { z } from 'zod';
import { recordProtectedAction } from '../observability.ts';
import { protectedStopSchema, type CriticalAdmission, type ProtectedStop } from './critical-control.ts';
import { featureFlags } from '../../../configs/feature-flags.ts';
import { checkCriticalFlag } from './posthog.ts';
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

type MarkdownRoot = ReturnType<typeof fromMarkdown>;
type MarkdownNode = MarkdownRoot | MarkdownRoot['children'][number];

function markdownText(node: MarkdownNode): string {
  if (node.type === 'html') return '';
  if (node.type === 'break') return ' ';
  if ('value' in node) return node.value;
  if ('alt' in node) return node.alt ?? '';
  return 'children' in node ? node.children.map(markdownText).join('') : '';
}

function extractDocumentItems(document: string) {
  const root = fromMarkdown(document, {
    extensions: [gfmTaskListItem()],
    mdastExtensions: [gfmTaskListItemFromMarkdown()],
  });
  const headings: string[] = [];
  const actionItems: string[] = [];
  function visit(node: MarkdownNode) {
    const label =
      node.type === 'heading'
        ? node
        : node.type === 'listItem' && node.checked === false
          ? node.children[0]
          : undefined;
    if (label) {
      const text = markdownText(label).replace(/\s+/gu, ' ').trim();
      if (text) (node.type === 'heading' ? headings : actionItems).push(text);
    }
    if ('children' in node) node.children.forEach(visit);
  }
  visit(root);
  return { headings, actionItems };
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
    let admission = await checkCriticalFlag(featureFlags.betaRuntimeEnabled, authority.subject, { signal });
    if (signal?.aborted && admission.outcome === 'allowed') {
      admission = { ...admission, outcome: 'uncertain', reason: 'cancelled' };
    }
    if (admission.outcome !== 'allowed') {
      authority.stopped = stoppedBy(admission);
      recordProtectedAction(mastra, admission, 'document-analysis', authority.workflowId, tracingContext);
      return authority.stopped;
    }
    // The controlled action is synchronous: permission is consumed without another await.
    const result = {
      wordCount: document.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu)?.length ?? 0,
      ...extractDocumentItems(document),
    };
    recordProtectedAction(mastra, admission, 'document-analysis', authority.workflowId, tracingContext);
    return result;
  } finally {
    release();
  }
}
