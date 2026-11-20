import { createRuntime, isDevelopmentServerChild } from './runtime.ts';

const runtime = createRuntime();
export const mastra = runtime.mastra;

// The real CLI server imports this module before it binds its HTTP listener.
if (isDevelopmentServerChild()) await runtime.start();
