import { z } from 'zod';

const wrappedRunInputSchema = z.object({ output: z.unknown() });

/**
 * One line for what a run was started with: text as typed, anything else as JSON. A step result hands its
 * `output` over, so that is what shows.
 */
export function formatRunInput(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;

  const text = z.string().safeParse(input);
  if (text.success) return text.data;

  const wrapped = wrappedRunInputSchema.safeParse(input);
  const value = wrapped.success ? wrapped.data.output : input;

  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}
