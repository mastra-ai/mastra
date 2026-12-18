import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { afterEach, describe } from 'vitest';
import { restoreContract } from '../../../../../../packages/core/src/knowledge/__tests__/restore-contract';
import { KnowledgeLibSQL } from './index';

describe('protected ordinary deletion groups in LibSQL', () => {
  let dir: string;
  let client: ReturnType<typeof createClient>;
  afterEach(() => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  restoreContract(async () => {
    dir = mkdtempSync(join(tmpdir(), 'restore-'));
    client = createClient({ url: `file:${join(dir, 'store.db')}` });
    return new KnowledgeLibSQL({ client });
  });
});
