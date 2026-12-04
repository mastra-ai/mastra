const MINIMUM_NODE_MAJOR = 24;

/**
 * psychoscript needs Node 24 built-ins (`Promise.withResolvers`, `Uint8Array` base64, `RegExp.escape`).
 * Fail with a clear message instead of an obscure error deep inside a run.
 */
export function assertSupportedNode(): void {
  const version = globalThis.process?.versions?.node;
  // Not Node (Bun, a browser bundle): psychoscript checks its own requirements there.
  if (!version) return;
  const major = Number.parseInt(version.split('.')[0] ?? '', 10);
  if (Number.isFinite(major) && major < MINIMUM_NODE_MAJOR) {
    throw new Error(
      `@mastra/psychoscript requires Node.js ${MINIMUM_NODE_MAJOR} or later, but this process runs Node.js ${version}. ` +
        `Upgrade Node.js to use Code Mode on psychoscript.`,
    );
  }
}
