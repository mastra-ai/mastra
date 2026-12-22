import { defineConfig } from 'oxlint';
import rootConfig, { noUselessCasts } from '../../oxlint.config.ts';

export default defineConfig({
  extends: [rootConfig],
  ignorePatterns: ['./*.d.ts', '**/*.d.ts', '!src/**/*.d.ts', '**/test-utils/**'],
  overrides: [noUselessCasts(['src/**/*.{ts,tsx}'])],
});
