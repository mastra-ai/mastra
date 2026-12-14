import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StorybookConfig } from '@storybook/react-vite';
import { mergeConfig } from 'vite';
import type { Plugin } from 'vite';
// `.js` resolves to the `.ts` file for both tsc and Storybook's config loader, which warns on extensionless imports.
import { appViteConfig } from '../scripts/app-vite-config.js';

const appsDir = fileURLToPath(new URL('../src/apps', import.meta.url));

/**
 * Serves each app's `src/apps/<app>/index.html` through Vite, as a dev server would, so a story can load the app
 * into an iframe from source with hot reload. Storybook runs Vite in middleware mode, which serves modules but not
 * HTML pages.
 */
const appPages: Plugin = {
  name: 'mastra-mcp-app-pages',
  configureServer(server) {
    server.middlewares.use(async (req, res, next) => {
      const app = req.url?.match(/^\/src\/apps\/([\w-]+)\/index\.html(?:\?|$)/)?.[1];
      if (!app) return next();
      try {
        const html = await readFile(`${appsDir}/${app}/index.html`, 'utf-8');
        res.setHeader('Content-Type', 'text/html');
        res.end(await server.transformIndexHtml(req.url!, html));
      } catch (error) {
        next(error);
      }
    });
  },
};

const config: StorybookConfig = {
  stories: ['../stories/**/*.stories.@(ts|tsx)'],
  framework: {
    name: getAbsolutePath('@storybook/react-vite'),
    options: {},
  },
  // Stories document apps, not component props, and react-docgen breaks on the Babel 8 this workspace resolves.
  typescript: { reactDocgen: false },
  viteFinal: config =>
    mergeConfig(mergeConfig(config, appViteConfig()), {
      plugins: [appPages],
      // Pre-bundle the apps' dependencies up front: discovering them when an iframe first loads reloads the page.
      optimizeDeps: { entries: ['src/apps/*/main.tsx'] },
    }),
};

export default config;

function getAbsolutePath(value: string): string {
  return dirname(fileURLToPath(import.meta.resolve(`${value}/package.json`)));
}
