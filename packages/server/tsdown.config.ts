import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { generateTypes } from '@internal/types-builder';
import { assertLatin1Dist } from '@internal/types-builder/check-ascii-output';
import { defineConfig } from 'tsdown';

// Rolldown's `require` helper for bundled CommonJS code runs `createRequire(import.meta.url)` as soon as the
// shared runtime chunk loads. Cloudflare Workers with a compatibility date before 2026-11-17 have no
// `import.meta.url`, so a Worker that imports `@mastra/server` failed to start, even though the code that
// calls `require` (image size probing) never ran. Create the `require` function on first use instead, and
// give it a base path when there is no `import.meta.url`: the bundled code only requires Node built-ins.
const EAGER_REQUIRE = 'var __require = /* #__PURE__ */ (() => createRequire(import.meta.url))();';
const LAZY_REQUIRE = `var __createdRequire;
var __require = (id) => (__createdRequire ??= createRequire(import.meta.url || 'file:///'))(id);`;
// Newer Rolldown versions also emit a per-chunk helper that is already lazy but has no base path fallback.
const CHUNK_REQUIRE = 'const require = __createRequire(import.meta.url);';
const CHUNK_REQUIRE_WITH_FALLBACK = "const require = __createRequire(import.meta.url || 'file:///');";
const REQUIRE_REWRITES: Array<[string, string]> = [
  [EAGER_REQUIRE, LAZY_REQUIRE],
  [CHUNK_REQUIRE, CHUNK_REQUIRE_WITH_FALLBACK],
];

// The replacements above match Rolldown's helper as text. If a Rolldown update changes that text, the build
// must fail instead of shipping the eager helper again.
function assertNoEagerRequire(dir: string) {
  for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    if (!/\.(js|mjs)$/.test(file)) continue;
    if (/createRequire\(\s*import\.meta\.url\s*\)/.test(readFileSync(join(dir, file), 'utf8'))) {
      throw new Error(`${file} calls createRequire(import.meta.url) when it loads. Update lazy-require-helper.`);
    }
  }
}

export default defineConfig({
  plugins: [
    {
      name: 'lazy-require-helper',
      renderChunk: code => {
        const rewritten = REQUIRE_REWRITES.reduce((out, [from, to]) => out.replaceAll(from, to), code);
        return rewritten === code ? null : rewritten;
      },
    },
  ],
  entry: [
    'src/index.ts',
    'src/server/handlers.ts',
    'src/server/handlers/*.ts',
    'src/server/a2a/store.ts',
    'src/server/server-adapter/index.ts',
    'src/server/auth/index.ts',
    'src/server/schemas/index.ts',
    'src/server/browser-stream/index.ts',
    '!src/server/handlers/*.test.ts',
    '!src/server/auth/*.test.ts',
    '!src/server/schemas/*.test.ts',
  ],
  format: ['esm', 'cjs'],
  fixedExtension: false,
  nodeProtocol: 'strip',
  clean: true,
  dts: false,
  treeshake: true,
  // Escape non-ASCII in strings, templates, regex literals and identifiers, including bundled
  // third-party code. V8 stores a script at one byte per character only when every character is
  // Latin-1, so one wider character doubles the memory a Cloudflare Worker spends holding its own
  // source. `assertLatin1Dist` enforces it in `onSuccess`.
  outputOptions: {
    charset: 'ascii',
  },
  // The `@mastra/agent-builder` package has `typescript` as a peer dependency and we don't want to bundle it
  deps: {
    // `@mastra/schema-compat/validation-runtime` stays an import so export conditions can pick the Workers
    // implementation when the app is bundled. Every other schema-compat entry is bundled.
    neverBundle: ['typescript', '@mastra/schema-compat/validation-runtime'],
    alwaysBundle: ['@internal/core', '@internal/voice', /^@mastra\/schema-compat(?:$|\/(?!validation-runtime$))/],
  },
  onSuccess: async () => {
    assertLatin1Dist(`${process.cwd()}/dist`);
    assertNoEagerRequire(`${process.cwd()}/dist`);
    await generateTypes(process.cwd(), new Set(['@internal/core', '@mastra/schema-compat', '@internal/voice']));
  },
});
