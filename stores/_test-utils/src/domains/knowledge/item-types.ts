import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { MastraCompositeStore } from '@mastra/core/storage';
import type { KnowledgeSequencesStorage, KnowledgeStorage } from '@mastra/core/storage';
import { beforeEach, describe, expect, it } from 'vitest';

type Result = Record<string, any>;

/**
 * Scope `itemTypeAccess` on a real store: a type's rules decide the role on its items, read stays behind
 * the sequence page's scope, and hidden types drop out of every read the store answers (lists,
 * direct item reads, search, summaries, item links). `createStore` returns a fresh or cleared store.
 */
export function createKnowledgeItemTypeTests(createStore: () => Promise<KnowledgeStorage> | KnowledgeStorage): void {
  describe('Knowledge scope itemTypeAccess', () => {
    let store: KnowledgeStorage;
    let sequences: KnowledgeSequencesStorage;
    let knowledge: Knowledge;

    // In org:acme members edit and admins own. Refunds: members only read, finance contributes.
    // Salaries: sealed, only HR. Findings: audit, a scope viewer, contributes.
    beforeEach(async () => {
      store = await createStore();
      await store.init();
      await store.dangerouslyClearAll();
      sequences = store.sequences!;
      const storage = new MastraCompositeStore({ id: 'item-types', domains: { knowledge: store } });
      knowledge = new Knowledge({
        storage,
        tools: true,
        scopes: {
          ...knowledgeMemoryScopes(),
          'org:$orgId': {
            access: [
              { principal: 'self', role: 'editor' },
              { principal: 'admin:$orgId', role: 'owner' },
              { principal: 'team:$orgId:audit', role: 'viewer' },
            ],
            itemTypeAccess: {
              refund: {
                access: [
                  { principal: 'self', role: 'viewer' },
                  { principal: 'team:$orgId:finance', role: 'contributor' },
                ],
              },
              salary: { inheritAccess: false, access: [{ principal: 'team:$orgId:hr', role: 'contributor' }] },
              finding: { access: [{ principal: 'team:$orgId:audit', role: 'contributor' }] },
            },
          },
          'admin:$orgId': { access: [{ principal: 'self', role: 'owner' }] },
          'team:$orgId:$teamId': { access: [{ principal: 'self', role: 'contributor' }] },
        },
      });
      (knowledge as any).logger = { warn() {}, debug() {}, info() {}, error() {} };
    });

    const as =
      (principals: string[]) =>
      async (tool: string, input: Record<string, unknown>): Promise<Result> =>
        (await knowledge.createTools({ principals })[tool]!.execute!(
          input as never,
          {
            agent: { agentId: principals.join('+') },
          } as never,
        )) as Result;
    const ORG = as(['org:acme']);
    const FINANCE = as(['org:acme', 'team:acme:finance']);
    const HR = as(['org:acme', 'team:acme:hr']);
    const AUDIT = as(['team:acme:audit']);
    const ADMIN = as(['admin:acme']);
    const bodies = (read: Result) => read.sequence.items.map((item: Result) => item.body).sort();

    async function incidentLog() {
      const page = (
        await FINANCE('knowledge_page', {
          op: 'write',
          scope: 'org:acme',
          name: 'Incident log',
          key: 'incident-log',
          body: 'Incidents.',
          sequence: { orderBy: 'timeline' },
        })
      ).page;
      const append = (who: typeof ORG, type: string, body: string) =>
        who('knowledge_sequence', { op: 'append', in: page.ref, type, body }).then(r => r.item as Result);
      const note = await append(FINANCE, 'note', 'checkout slow');
      const refund = await append(FINANCE, 'refund', 'refunded checkout order 7');
      const salary = await append(HR, 'salary', 'checkout raise for pat');
      return { id: page.id as string, ref: page.ref as string, note, refund, salary, append };
    }

    it('replaces the scope rule only for the principal a type rule names', async () => {
      const log = await incidentLog();
      expect(bodies(await ORG('knowledge_read', { page: log.ref }))).toEqual([
        'checkout slow',
        'refunded checkout order 7',
      ]);
      await expect(log.append(ORG, 'refund', 'mine')).rejects.toThrow(
        'Appending a "refund" item needs contributor on "refund" items in "org:acme"; this run has viewer there.',
      );
      await log.append(ORG, 'note', 'members still write notes');
      // The admin rule isn't named by refund, so the admin keeps owner on refunds.
      await ADMIN('knowledge_sequence', { op: 'remove', item: log.refund.ref, version: 1 });
    });

    it('seals a type with inheritAccess false: only its own principals reach it', async () => {
      const log = await incidentLog();
      expect(bodies(await HR('knowledge_read', { page: log.ref }))).toContain('checkout raise for pat');
      expect(bodies(await ADMIN('knowledge_read', { page: log.ref }))).not.toContain('checkout raise for pat');
      await expect(ADMIN('knowledge_sequence', { op: 'remove', item: log.salary.ref, version: 1 })).rejects.toThrow(
        /not found/i,
      );
    });

    it('lets a type rule raise a scope viewer to contributor for that type only', async () => {
      const log = await incidentLog();
      await log.append(AUDIT, 'finding', 'refund approvals lack a second signer');
      await expect(log.append(AUDIT, 'note', 'x')).rejects.toThrow(/needs contributor/);
    });

    it('never opens the page: a type rule needs read on the sequence page scope', async () => {
      const log = await incidentLog();
      const hrOnly = as(['team:acme:hr']);
      await expect(hrOnly('knowledge_read', { page: log.ref })).rejects.toThrow(/not found/i);
      await expect(log.append(hrOnly, 'salary', 'x')).rejects.toThrow(/not found/i);
    });

    it('hides a type the run reaches no role on from lists, direct reads, search, summaries and item links', async () => {
      const log = await incidentLog();
      const salaryId = (log.salary.ref as string).split('@').at(-1)!;
      const noteId = (log.note.ref as string).split('@').at(-1)!;
      await HR('knowledge_page', {
        op: 'write',
        scope: 'org:acme',
        name: 'Memo',
        key: 'memo',
        body: `See [[${log.note.ref}]] and [[${log.salary.ref}]].`,
      });
      const org = await knowledge.readScopeFor(['org:acme']);
      const hr = await knowledge.readScopeFor(['org:acme', 'team:acme:hr']);

      const listed = await sequences.listItems({ sequenceId: log.id, read: org, limit: 100 });
      expect(listed.items.map(item => item.body).sort()).toEqual(['checkout slow', 'refunded checkout order 7']);
      expect(await sequences.getItem({ sequenceId: log.id, id: salaryId, read: org })).toBeNull();
      expect(await sequences.getItem({ sequenceId: log.id, id: salaryId, read: hr })).not.toBeNull();
      expect(
        (await sequences.searchItems({ query: 'checkout', read: org, limit: 10 })).map(item => item.body).sort(),
      ).toEqual(['checkout slow', 'refunded checkout order 7']);
      const [summary] = await sequences.listSequenceSummaries({ pageIds: [log.id], read: org });
      expect(summary!.itemCount).toBe(2);

      const linked = async (read: typeof org) =>
        (await store.listItemLinkWindow({ pageId: log.id, itemIds: [noteId, salaryId], read }))
          .filter(window => window.in.edges.length > 0)
          .map(window => window.itemId)
          .sort();
      expect(await linked(hr)).toEqual([noteId, salaryId].sort());
      expect(await linked(org)).toEqual([noteId]);
    });
  });
}
