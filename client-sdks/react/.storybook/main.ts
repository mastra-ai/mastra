import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StorybookConfig } from '@storybook/react-vite';

const config: StorybookConfig = {
  stories: ['../src/**/*.stories.@(js|jsx|mjs|ts|tsx)'],
  addons: [],
  framework: {
    name: getAbsolutePath('@storybook/react-vite'),
    options: {},
  },
  typescript: {
    reactDocgen: 'react-docgen-typescript',
  },
  viteFinal: config => ({
    ...config,
    // Components are TypeScript: keep their docgen plugin, but skip the JS fallback,
    // whose react-docgen calls Babel 8's loadPartialConfig synchronously and fails the build.
    plugins: config.plugins?.filter(
      plugin => !plugin || !('name' in plugin) || plugin.name !== 'storybook:react-docgen-plugin',
    ),
  }),
};

export default config;

function getAbsolutePath(value: string): any {
  return dirname(fileURLToPath(import.meta.resolve(`${value}/package.json`)));
}
