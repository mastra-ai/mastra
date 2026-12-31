/**
 * Attention routes: k-way merge of the per-kind providers on `occurredAt desc`.
 * The wire cursor is a per-kind map — each kind's stream resumes independently,
 * `null` meaning "not started yet", an absent kind meaning "exhausted".
 */

import type { ApiRoute } from '@mastra/core/server';

import { operationRoute } from '../api/http.js';
import { defineOperation, json } from '../api/operation.js';
import type { FactoryOperation, OperationContext, OperationInput } from '../api/operation.js';
import type { BoardRegistry } from '../boards/index.js';
import type { ProjectBoardSource } from '../boards/project-boards.js';

import type { LiveSessions } from '../session/live-sessions.js';
import type {
  FactoryAttentionKind,
  FactoryAttentionReceiptAction,
  WorkItemsStorage,
} from '../storage/domains/work-items/base.js';
import { factoryAttentionKey } from '../storage/domains/work-items/base.js';
import { ParkedRunAttentionProvider } from './attention-parked.js';
import { proposedDecisionAttentionSpec } from './attention-proposed.js';
import type {
  AttentionPageResult,
  AttentionProvider,
  AttentionScope,
  AttentionStreamPosition,
} from './attention-providers.js';
import { DecisionAttentionProvider, failedDecisionAttentionSpec } from './attention-providers.js';
import { FACTORY_ROUTE_CONTRACTS } from './contracts.js';
import type { RouteAuth } from './route.js';

export { factoryDecisionType } from './attention-providers.js';

interface AttentionRouteDependencies {
  workItems: WorkItemsStorage;
  boards: BoardRegistry | ProjectBoardSource;
  liveSessions: Pick<LiveSessions, 'parked' | 'parkedIn'>;
  /** The caller and the project in the `:id` param; throws the refusal otherwise. */
  resolveProject(input: OperationInput, ctx: OperationContext): Promise<AttentionScope>;
  auth: RouteAuth;
}

type AttentionCursorMap = Map<FactoryAttentionKind, AttentionStreamPosition | undefined>;

function encodeAttentionCursor(cursors: AttentionCursorMap): string {
  const wire: Record<string, [string, string] | null> = {};
  for (const [kind, position] of cursors) {
    wire[kind] = position ? [position.occurredAt.toISOString(), position.id] : null;
  }
  return Buffer.from(JSON.stringify(wire), 'utf8').toString('base64url');
}

interface MergedAttentionPage {
  items: Array<Record<string, unknown>>;
  hasMore: boolean;
  nextCursor?: string;
}

/**
 * Take the newest `limit` entries across provider pages. Each kind's next
 * cursor is the resume position of its last consumed entry; a kind consumed to
 * the end inherits the provider's own continuation.
 */
function mergeAttentionPages(
  pages: Array<{
    kind: FactoryAttentionKind;
    incoming: AttentionStreamPosition | undefined;
    result: AttentionPageResult;
  }>,
  limit: number,
): MergedAttentionPage {
  const consumed = new Map(pages.map(page => [page.kind, 0]));
  const items: Array<Record<string, unknown>> = [];
  while (items.length < limit) {
    let best: { kind: FactoryAttentionKind; at: number } | undefined;
    for (const page of pages) {
      const next = page.result.entries[consumed.get(page.kind) ?? 0];
      if (!next) continue;
      const at = next.occurredAt.getTime();
      if (!best || at > best.at) best = { kind: page.kind, at };
    }
    if (!best) break;
    const index = consumed.get(best.kind) ?? 0;
    const entry = pages.find(page => page.kind === best.kind)?.result.entries[index];
    if (!entry) break;
    items.push(entry.item);
    consumed.set(best.kind, index + 1);
  }

  const nextCursors: AttentionCursorMap = new Map();
  let hasMore = false;
  for (const page of pages) {
    const used = consumed.get(page.kind) ?? 0;
    const entries = page.result.entries;
    if (used < entries.length) {
      hasMore = true;
      const lastConsumed = used > 0 ? entries[used - 1] : undefined;
      nextCursors.set(page.kind, lastConsumed ? lastConsumed.resumeCursor : page.incoming);
      continue;
    }
    if (page.result.hasMore) {
      hasMore = true;
      nextCursors.set(page.kind, page.result.continuation ?? entries.at(-1)?.resumeCursor ?? page.incoming);
    }
  }
  return {
    items,
    hasMore,
    ...(hasMore && nextCursors.size > 0 ? { nextCursor: encodeAttentionCursor(nextCursors) } : {}),
  };
}

function receiptOperation(
  dependencies: AttentionRouteDependencies,
  key: 'attentionRead' | 'attentionArchive' | 'attentionRestore',
  action: FactoryAttentionReceiptAction,
): FactoryOperation {
  const contract = FACTORY_ROUTE_CONTRACTS[key];
  return defineOperation(key, {
    // A viewer keeps their own inbox: marking an item read changes only their receipt.
    access: 'read',
    effect: 'change',
    handle: async (input, ctx) => {
      const resolved = await dependencies.resolveProject(input, ctx);
      const parsedPath = contract.pathSchema.safeParse({
        id: resolved.factoryProjectId,
        kind: input.param('kind'),
        sourceId: input.param('sourceId'),
        occurrence: input.param('occurrence'),
      });
      if (!parsedPath.success) return json({ error: 'invalid_attention_item' }, 422);
      const { kind, sourceId, occurrence } = parsedPath.data;
      const stillParked =
        kind !== 'agent-waiting' || dependencies.liveSessions.parked(sourceId)?.suspendedAt === occurrence;
      if (!stillParked) return json({ error: 'attention_item_not_current' }, 409);
      await dependencies.workItems.ensureReady();
      const receipt = await dependencies.workItems.setAttentionReceipt({
        orgId: resolved.orgId,
        factoryProjectId: resolved.factoryProjectId,
        userId: resolved.userId,
        identity: { kind, sourceId, occurrence },
        action,
        now: new Date(),
      });
      if (!receipt) return json({ error: 'attention_item_not_current' }, 409);
      return json({
        receipt: {
          key: factoryAttentionKey(resolved.factoryProjectId, receipt),
          state: receipt.state,
          readAt: receipt.readAt.toISOString(),
          archivedAt: receipt.archivedAt?.toISOString() ?? null,
        },
      });
    },
  });
}

export function attentionOperations(dependencies: AttentionRouteDependencies): FactoryOperation[] {
  const { workItems, boards, liveSessions } = dependencies;
  const providers: AttentionProvider[] = [
    new DecisionAttentionProvider({ workItems, boards }, failedDecisionAttentionSpec),
    new DecisionAttentionProvider({ workItems, boards }, proposedDecisionAttentionSpec),
    new ParkedRunAttentionProvider({ workItems, liveSessions }),
  ];

  return [
    defineOperation('attentionList', {
      access: 'read',
      effect: 'read',
      handle: async (input, ctx) => {
        const resolved = await dependencies.resolveProject(input, ctx);
        const query = FACTORY_ROUTE_CONTRACTS.attentionList.querySchema.safeParse({
          view: input.query('view'),
          kind: input.queries('kind'),
          before: input.query('before'),
          limit: input.query('limit'),
          search: input.query('search'),
        });
        if (!query.success) {
          const field = query.error.issues[0]?.path[0];
          return json(
            {
              error:
                field === 'kind'
                  ? 'invalid_attention_kind'
                  : field === 'before'
                    ? 'invalid_cursor'
                    : 'invalid_attention_view',
            },
            400,
          );
        }
        const { view, before, search, limit } = query.data;
        const kinds = query.data.kind ?? providers.map(provider => provider.kind);
        await workItems.ensureReady();

        const active = providers.filter(
          provider => kinds.includes(provider.kind) && (!before || before.has(provider.kind)),
        );

        const [summaries, pages] = await Promise.all([
          Promise.all(
            providers.map(async provider => ({
              kind: provider.kind,
              counts: await provider.counts(resolved),
              latest: await provider.latest(resolved),
            })),
          ),
          Promise.all(
            active.map(async provider => ({
              kind: provider.kind,
              incoming: before?.get(provider.kind),
              result: await provider.page(resolved, {
                view,
                ...(search ? { search } : {}),
                before: before?.get(provider.kind),
                limit,
              }),
            })),
          ),
        ]);

        const merged = mergeAttentionPages(pages, limit);

        return json({
          items: merged.items,
          kinds: Object.fromEntries(
            summaries.map(summary => [
              summary.kind,
              {
                ...summary.counts,
                latest: summary.latest ? { ...summary.latest, at: summary.latest.at.toISOString() } : null,
              },
            ]),
          ),
          hasMore: merged.hasMore,
          ...(merged.nextCursor ? { nextCursor: merged.nextCursor } : {}),
        });
      },
    }),
    defineOperation('attentionReadAll', {
      access: 'read',
      effect: 'change',
      handle: async (input, ctx) => {
        const resolved = await dependencies.resolveProject(input, ctx);
        const query = FACTORY_ROUTE_CONTRACTS.attentionReadAll.querySchema.safeParse({
          before: input.query('before'),
        });
        if (!query.success) return json({ error: 'invalid_cursor' }, 400);
        const { before } = query.data;
        await workItems.ensureReady();

        const now = new Date();
        const active = providers.filter(provider => !before || before.has(provider.kind));
        const nextCursors: AttentionCursorMap = new Map();
        let hasMore = false;
        for (const provider of active) {
          const result = await provider.markAllRead(resolved, { before: before?.get(provider.kind), now });
          if (result.hasMore) {
            hasMore = true;
            if (result.continuation) nextCursors.set(provider.kind, result.continuation);
          }
        }
        return json({
          ok: true,
          hasMore,
          ...(hasMore && nextCursors.size > 0 ? { nextCursor: encodeAttentionCursor(nextCursors) } : {}),
        });
      },
    }),
    receiptOperation(dependencies, 'attentionRead', 'read'),
    receiptOperation(dependencies, 'attentionArchive', 'archive'),
    receiptOperation(dependencies, 'attentionRestore', 'restore'),
  ];
}

export function buildAttentionRoutes(dependencies: AttentionRouteDependencies): ApiRoute[] {
  return attentionOperations(dependencies).map(operation => operationRoute(operation, dependencies));
}
