import { describe, expectTypeOf, it } from 'vitest';
import { z } from 'zod';

import { CredentialSource } from './source';
import { Vault } from './index';
import type { VaultOptions } from './index';

declare const storage: VaultOptions['storage'];
declare const encryption: VaultOptions['encryption'];

describe('VaultOptions.sources', () => {
  it('accepts sources with typed params', () => {
    const regional = new CredentialSource({
      id: 'regional',
      hosts: (params: { region: string }) => [`${params.region}.api.example.com`],
      params: z.object({ region: z.string() }),
      runtimes: { server: {} },
      authorize: async ({ params }) => params.region.length > 0,
      resolve: async ({ params }) => ({ headers: { 'x-region': params.region } }),
    });
    expectTypeOf(regional.hostsFor).parameter(0).toEqualTypeOf<{ region: string }>();

    new Vault({
      storage,
      encryption,
      sources: [regional],
    });
  });
});
