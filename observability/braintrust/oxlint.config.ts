import { defineConfig } from 'oxlint';
import rootConfig, { noUselessCasts } from '../../oxlint.config.ts';

export default defineConfig({
  extends: [rootConfig],
  ignorePatterns: ['examples/**'],
  overrides: [noUselessCasts(['src/**/*.{ts,tsx}'])],
});
