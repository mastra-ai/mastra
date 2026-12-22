import { defineConfig } from 'oxlint';
import rootConfig, { noUselessCasts } from '../../oxlint.config.ts';

export default defineConfig({
  extends: [rootConfig],
  ignorePatterns: ['**/vitest.perf.config.ts'],
  overrides: [noUselessCasts(['src/**/*.{ts,tsx}'])],
});
