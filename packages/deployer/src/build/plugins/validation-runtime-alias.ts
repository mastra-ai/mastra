import { fileURLToPath } from 'node:url';
import type { Plugin } from 'rollup';

const VALIDATION_RUNTIME = '@mastra/schema-compat/validation-runtime';

// @mastra/server is inlined into the bundle but leaves this import external so Workers builds can swap it.
// The project might not have @mastra/schema-compat installed, so resolve it from the deployer instead.
export function aliasValidationRuntime(): Plugin {
  return {
    name: 'validation-runtime-alias',
    resolveId(id: string) {
      if (id !== VALIDATION_RUNTIME && !id.startsWith(`${VALIDATION_RUNTIME}/`)) {
        return;
      }

      return fileURLToPath(import.meta.resolve(id));
    },
  } satisfies Plugin;
}
