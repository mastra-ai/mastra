import type { TestExporter } from './exporters';

/**
 * Waits until every span the exporter has seen start has also ended, and `ready` holds. Span data such as
 * failure metadata and phase timings arrives only with the end event, so a wait that counts span ids can
 * return while a span has only its start. Throws with what is still open when `timeoutMs` passes.
 */
export async function waitForEndedSpans(
  exporter: TestExporter,
  ready: () => boolean,
  what: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const open = exporter.getIncompleteSpans();
    if (open.length === 0 && ready()) return;
    if (Date.now() >= deadline) {
      const names = open.map(({ span }) => span?.name ?? 'unknown').join(', ');
      throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}. Spans without an end: ${names || 'none'}`);
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
