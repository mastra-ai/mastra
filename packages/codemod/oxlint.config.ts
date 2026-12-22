import { defineConfig } from 'oxlint';
import rootConfig, { noUselessCasts } from '../../oxlint.config.ts';

export default defineConfig({
  extends: [rootConfig],
  ignorePatterns: ['src/test/__fixtures__/**'],
  overrides: [noUselessCasts(['src/**/*.{ts,tsx}'])],
});
