import { expectTypeOf, test } from 'vitest';
import type { MastraClient } from '../src/index';

declare const client: MastraClient;

test('scoreFailures may be missing, because servers that predate it omit the field', async () => {
  const result = await client.submitExperimentResult({ datasetId: 'ds-1', experimentId: 'exp-1', itemId: 'item-1' });
  expectTypeOf(result.scoreFailures).toEqualTypeOf<Array<{ scorerId: string; error: string }> | undefined>();
});
