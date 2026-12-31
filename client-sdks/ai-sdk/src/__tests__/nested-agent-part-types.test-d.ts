import { describe, expectTypeOf, it } from 'vitest';

import type { AgentDataPart, AgentStepDataPart } from '../index';

describe('nested agent part types (#32326)', () => {
  it('types tool calls and results as flat payloads', () => {
    expectTypeOf<AgentDataPart['data']['toolCalls'][number]['toolName']>().toEqualTypeOf<string>();
    expectTypeOf<AgentStepDataPart['data']['step']['staticToolResults'][number]['toolName']>().toEqualTypeOf<string>();
  });

  it('keeps the named response fields and widens only the timestamp', () => {
    type Response = AgentDataPart['data']['response'];
    expectTypeOf<Response['id']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Response['modelId']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Response['headers']>().toEqualTypeOf<Record<string, string> | undefined>();
    expectTypeOf<Response['timestamp']>().toEqualTypeOf<Date | string | undefined>();
  });
});
