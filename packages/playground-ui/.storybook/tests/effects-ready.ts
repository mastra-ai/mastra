/**
 * Resolves once the story's effects have run. A play function can start just before them, and a key pressed then
 * reaches no `document` listener.
 */
export function effectsReady() {
  return new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve)));
}
