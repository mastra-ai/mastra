// Bundled by `custom-route-request-retention.test.ts` with the production Rollup
// tree-shaking presets `mastra build` uses, to assert the custom-route request
// retention survives bundling (#31937).
//
// The import resolves to the real `@mastra/server` helper through a resolve plugin
// in the test; it is deliberately not a package export. This directory is excluded
// from the package tsconfig, so the bare specifier is only ever resolved at bundle
// time.
import { retainRequestWhileBodyIsOpen } from '@mastra/server/server-adapter/retain-request';

export function wrap(response: Response, request: Request, signal: AbortSignal | undefined): Response {
  return signal ? retainRequestWhileBodyIsOpen(response, request) : response;
}
