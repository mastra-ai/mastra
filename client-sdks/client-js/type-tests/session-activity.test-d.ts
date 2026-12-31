import { expectTypeOf, test } from 'vitest';
import type { MastraClient } from '../src/index';

declare const client: MastraClient;

test('sessionStatuses may be missing, because Factory servers that predate it omit the field', async () => {
  const activity = await client.getFactory('fp-1').sessionActivity();
  expectTypeOf(activity.sessionStatuses).toEqualTypeOf<
    Record<string, 'waiting' | 'working' | 'initializing' | 'idle' | 'done'> | undefined
  >();
});
