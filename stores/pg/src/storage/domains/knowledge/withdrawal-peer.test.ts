import { KnowledgeUnsupportedCapabilityError } from '@mastra/core/storage';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { KnowledgePG } from './index';

it('refuses withdrawals when Core lacks the ledger factory', async () => {
  const pool = new Pool();
  const store = new KnowledgePG({ pool });
  try {
    Object.defineProperty(store, 'createWithdrawalLedger', { value: undefined });
    expect(() => store.withdrawals).toThrow(KnowledgeUnsupportedCapabilityError);
  } finally {
    await pool.end();
  }
});
