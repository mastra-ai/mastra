import type { GoogleGenerativeAIProviderOptions } from '@ai-sdk/google-v7';
import { describe, expectTypeOf, it } from 'vitest';
import type { GoogleProviderOptions } from './provider-options';

// @ai-sdk/google v6 declarations fail strict consumers without skipLibCheck (TS2411 on usageMetadata),
// and core ships whatever declarations its public types reference. The v7 declarations don't have that problem.
describe('GoogleProviderOptions', () => {
  it('comes from @ai-sdk/google v7', () => {
    expectTypeOf<GoogleProviderOptions>().toEqualTypeOf<GoogleGenerativeAIProviderOptions>();
  });
});
