import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);

// Vitest loads `vitest.config.ts` outside the test runtime. On Vitest 3 and in CommonJS
// projects, loading `vitest` there fails, so the reporter entry must not load it.
describe('@mastra/evals/vitest/reporter', () => {
  it('loads with require() in a config file', () => {
    const { MastraEvalsReporter } = require('@mastra/evals/vitest/reporter');
    expect(new MastraEvalsReporter()).toBeInstanceOf(MastraEvalsReporter);
  });
});
