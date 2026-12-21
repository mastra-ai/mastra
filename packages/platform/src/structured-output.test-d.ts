import { expectTypeOf, it } from 'vitest';
import { z } from 'zod/v4';
import type { PlatformAgent } from './agents/platform-agent';

declare const agent: PlatformAgent;

it('distinguishes partial schema inputs from parsed results', async () => {
  const schema = z.object({
    tags: z.array(z.string()).default([]),
    date: z.string().transform(value => new Date(value)),
  });
  type Output = { tags: string[]; date: Date };
  const result = await agent.generate('test', {
    structuredOutput: { schema },
    onChunk(chunk) {
      if (chunk.type === 'object') expectTypeOf(chunk.object.date).toEqualTypeOf<string | undefined>();
    },
  });
  expectTypeOf(result.object).toEqualTypeOf<Output>();
  const stream = await agent.stream('test', {
    structuredOutput: { schema },
    onChunk(chunk) {
      if (chunk.type === 'object') expectTypeOf(chunk.object.date).toEqualTypeOf<string | undefined>();
    },
  });
  expectTypeOf(await stream.object).toEqualTypeOf<Output>();
  expectTypeOf(stream.objectStream).toEqualTypeOf<
    import('node:stream/web').ReadableStream<Partial<z.input<typeof schema>>>
  >();
  const chunk = (await stream.fullStream.getReader().read()).value;
  if (chunk?.type === 'object') expectTypeOf(chunk.object.date).toEqualTypeOf<string | undefined>();
  if (chunk?.type === 'object-result') expectTypeOf(chunk.object).toEqualTypeOf<Output>();
});
