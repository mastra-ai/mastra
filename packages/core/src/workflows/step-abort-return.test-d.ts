import { describe, expectTypeOf, it } from 'vitest';
import { z } from 'zod/v4';
import { createStep as createEventedStep } from './evented';
import type { InnerOutput } from './step';
import { createStep } from './workflow';

describe('abort() in a step with an outputSchema (#32982)', () => {
  it('can be returned like suspend() and bail()', () => {
    createStep({
      id: 'abort-check',
      inputSchema: z.object({ cancel: z.boolean() }),
      outputSchema: z.object({ ok: z.boolean() }),
      execute: async ({ inputData, abort }) => {
        expectTypeOf(abort).returns.toEqualTypeOf<InnerOutput>();
        if (inputData.cancel) return abort();
        return { ok: true };
      },
    });

    createEventedStep({
      id: 'abort-check-evented',
      inputSchema: z.object({ cancel: z.boolean() }),
      outputSchema: z.object({ ok: z.boolean() }),
      execute: async ({ inputData, abort }) => {
        if (inputData.cancel) return abort();
        return { ok: true };
      },
    });
  });
});
