import { expect, it } from 'vitest';
import { LibSQLStore } from '../../../../../stores/libsql/src';
import { Knowledge } from '../index';

it('gives the same scope guidance for missing and unreadable pages without disclosing their existence', async () => {
  const messages: string[] = [];
  for (const exists of [false, true]) {
    const storage = new LibSQLStore({ id: `scope-guidance-${exists}`, url: ':memory:' });
    try {
      const knowledge = new Knowledge({
        storage,
        scopes: {
          'team:$teamId': { access: [{ principal: 'self', role: 'owner' }] },
        },
      });
      if (exists) {
        await knowledge.upsertPage({
          scope: 'team:other',
          path: 'guide',
          name: 'Private guide',
          body: 'Private content',
        });
      }
      const tools = knowledge.createTools({ read: true, principals: ['team:mine'] });
      const result = await tools.knowledge_read!.execute!({ page: 'team:other#guide' } as never, {} as never).then(
        () => {
          throw new Error('Expected the read to fail');
        },
        error => error as Error,
      );
      expect(result.name).toBe('KnowledgeNotFoundError');
      expect(result.message).not.toContain('Private');
      messages.push(result.message);
    } finally {
      await storage.close();
    }
  }
  expect(messages[0]).toBe(messages[1]);
  expect(messages[0]).toContain('not found or not readable');
  expect(messages[0]).toContain('knowledge_read without a page');
});
