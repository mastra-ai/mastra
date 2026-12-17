// The JSON Schema adapter imports its validation runtime through the package's own
// `./validation-runtime` export, so bundlers can swap the implementation by export condition.
// This declares that import for the type checker, which would otherwise need a built `dist`.
// A tsconfig `paths` entry would do the same, but esbuild and Rollup read it too and would then
// resolve the import to the Ajv source file, skipping the export conditions.
declare module '@mastra/schema-compat/validation-runtime' {
  export const assertSupported: import('./validation-runtime.types').AssertSupported;
  export const compile: import('./validation-runtime.types').Compile;
}
