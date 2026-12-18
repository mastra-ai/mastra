import { createClient } from '@libsql/client';
import { KnowledgeUnsupportedCapabilityError } from '@mastra/core/storage';
import { expect, it } from 'vitest';
import { KnowledgeLibSQL } from './index';

it('refuses withdrawals when Core lacks the ledger factory', () => {
  const client = createClient({ url: 'file::memory:' });
  const store = new KnowledgeLibSQL({ client });
  try {
    Object.defineProperty(store, 'createWithdrawalLedger', { value: undefined });
    expect(() => store.withdrawals).toThrow(KnowledgeUnsupportedCapabilityError);
  } finally {
    client.close();
  }
});
