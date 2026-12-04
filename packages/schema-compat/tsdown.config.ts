import { generateTypes } from '@internal/types-builder';
import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: [
    'src/index.ts',
    'src/schema.ts',
    'src/zod-to-json.ts',
    'src/json-to-zod.ts',
    'src/standard-schema/adapters/ai-sdk.ts',
    'src/standard-schema/adapters/json-schema.ts',
    'src/standard-schema/adapters/validation-runtime.ts',
    'src/standard-schema/adapters/validation-runtime.workerd.ts',
    'src/standard-schema/adapters/zod-v3.ts',
  ],
  format: ['esm', 'cjs'],
  fixedExtension: false,
  nodeProtocol: 'strip',
  clean: true,
  dts: false,
  treeshake: true,
  deps: {
    // json-schema-to-zod and zod-to-json-schema only expose a real default export in their ESM
    // builds; when externalized, the CJS output calls `require(...).default` which is undefined.
    // The JSON Schema adapter imports its validation runtime by package name so that export conditions
    // can swap it (see `./validation-runtime` in package.json). Bundling it would pin Ajv.
    neverBundle: ['@mastra/schema-compat/validation-runtime'],
    alwaysBundle: [
      '@internal/ai-sdk-v4',
      // Only the `workerd` runtime imports it; bundled so installs that never run on Workers skip it.
      '@cfworker/json-schema',
      'ajv',
      'ajv-formats',
      'json-schema-to-zod',
      'zod-to-json-schema',
      'zod-from-json-schema-v3',
    ],
  },
  onSuccess: async () => {
    await generateTypes(
      process.cwd(),
      new Set([
        '@internal/ai-sdk-v4',
        '@internal/ai-sdk-v5',
        '@internal/ai-v6',
        '@standard-schema/spec',
        '@types/json-schema',
        'ajv',
        'fast-uri',
        'fast-deep-equal',
        'json-schema-to-zod',
        'zod-to-json-schema',
        'zod-from-json-schema-v3',
      ]),
    );
  },
});
