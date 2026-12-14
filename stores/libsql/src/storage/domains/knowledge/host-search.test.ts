import { afterEach } from 'vitest';
import { createHostSearchTests } from '../../../../../../packages/core/src/knowledge/__tests__/host-search-fixtures';
import { LibSQLStore } from '../../index';

let store: LibSQLStore;
afterEach(async () => store?.close());
createHostSearchTests(() => (store = new LibSQLStore({ id: 'host-search', url: ':memory:' })));
