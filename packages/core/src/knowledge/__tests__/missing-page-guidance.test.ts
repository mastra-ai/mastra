import { expect, it } from 'vitest';
import { LibSQLStore } from '../../../../../stores/libsql/src';
import { Knowledge } from '../index';

it.each([true, false])('gives identical missing-page guidance with read tools %s', async read => {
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
      const tools = knowledge.createTools({ read, write: true, principals: ['team:mine'] });
      expect(Boolean(tools.knowledge_read)).toBe(read);
      const execute = read
        ? () => tools.knowledge_read!.execute!({ page: 'team:other#guide' } as never, {} as never)
        : () =>
            tools.knowledge_note!.execute!({ op: 'add', page: 'team:other#guide', text: 'Note' } as never, {} as never);
      const result = await Promise.resolve(execute()).then(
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
  expect(messages[0]).toContain('held scopes and access');
  if (read) expect(messages[0]).toContain('knowledge_read without a page');
  else expect(messages[0]).not.toContain('knowledge_read');
});
