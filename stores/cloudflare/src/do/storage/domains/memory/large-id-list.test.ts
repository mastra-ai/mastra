import { createLargeIdListTests } from '@internal/storage-test-utils';
import { afterAll, beforeAll, describe, vi } from 'vitest';

import { startDurableObject } from '../../__tests__/workerd';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// A Durable Object refuses a statement with more than 100 bound parameters ("too many SQL variables"). node:sqlite
// allows far more, so these cases only mean something in workerd.
const object = await startDurableObject();
afterAll(() => object.stop());

describe('CloudflareDOStorage', () => {
  const storage = object.createStore('large_list_');
  beforeAll(() => storage.init());

  createLargeIdListTests({ storage });
});
