import { fileURLToPath } from 'node:url';
import { generateTypes } from '@internal/types-builder';
import { defineConfig } from 'tsdown';

const REGEXP_ESCAPE_MODULE = /[\\/]psychoscript[\\/]dist[\\/]stdlib[\\/]regexp\.js$/;
const NATIVE_REGEXP_ESCAPE = 'RegExp.escape(args[0])';
const regexpEscapeFallback = fileURLToPath(new URL('./src/regexp-escape.ts', import.meta.url));

/**
 * Node 22 has no `RegExp.escape`, which psychoscript's builtin of the same name calls. Route that
 * call to the spec fallback when the host lacks it. Fails the build if psychoscript moves the call,
 * so an upgrade can't silently drop the fallback.
 */
function routeRegExpEscape() {
  let routed = false;
  return {
    name: 'route-regexp-escape',
    transform(code: string, id: string) {
      if (!REGEXP_ESCAPE_MODULE.test(id)) return null;
      if (!code.includes(NATIVE_REGEXP_ESCAPE)) {
        throw new Error(`psychoscript no longer calls ${NATIVE_REGEXP_ESCAPE} in ${id}; update tsdown.config.ts`);
      }
      routed = true;
      return (
        `import { escapeRegExp as __escapeRegExp } from ${JSON.stringify(regexpEscapeFallback)};\n` +
        code.replace(NATIVE_REGEXP_ESCAPE, '(RegExp.escape ?? __escapeRegExp)(args[0])')
      );
    },
    buildEnd() {
      if (!routed) throw new Error(`psychoscript's RegExp.escape module was not bundled; update tsdown.config.ts`);
    },
  };
}

export default defineConfig({
  // `isolation: 'worker'` starts `worker-entry.js` (or `.cjs`) from next to the module that loads it.
  entry: { index: 'src/index.ts', 'worker-entry': 'src/runner/worker-entry.ts' },
  format: ['esm', 'cjs'],
  fixedExtension: false,
  nodeProtocol: 'strip',
  dts: false,
  treeshake: true,
  clean: true,
  plugins: [routeRegExpEscape()],
  deps: {
    neverBundle: ['@mastra/core', 'zod'],
    // psychoscript declares Node 24 but runs on Node 22 apart from RegExp.escape (routed above).
    // Bundling it, with the acorn version it pins, avoids its engine warning on install and keeps
    // the interpreter build fixed, which checkpoints depend on.
    // Only src/test-utils imports @internal/ai-sdk-v5, and the entry doesn't reach test-utils.
    alwaysBundle: ['@internal/ai-sdk-v5', 'psychoscript', 'acorn'],
  },
  onSuccess: async () => {
    await generateTypes(process.cwd(), new Set(['psychoscript']));
  },
});
