import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import type { Plugin, UserConfig } from 'vite';

const shared = (file: string) => fileURLToPath(new URL(`../src/shared/${file}`, import.meta.url));

/**
 * Swaps heavy Studio dependencies for light stand-ins, which more than halves the trace viewer:
 * - span details draw each tool call with the chat's `MessageRow`, which brings the whole chat (forms, workflow
 *   graphs, nested MCP App hosting); apps draw tool calls as JSON.
 * - the code editor pretty-prints with prettier; apps only need JSON, which `JSON.stringify` formats.
 */
const lightStudio: Plugin = {
  name: 'mastra-light-studio',
  enforce: 'pre',
  resolveId(source, importer) {
    if (!importer?.includes('/playground-ui/')) return null;
    if (/\/chat\/messages\/message-row(\.es)?\.js$/.test(source)) return shared('tool-call-row.tsx');
    if (source.startsWith('prettier/')) return shared('prettier-lite.ts');
    return null;
  },
};

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as {
  version: string;
};

/** The Vite config every app is compiled with, shared by the production build and Storybook's dev server. */
export function appViteConfig(): UserConfig {
  return {
    plugins: [lightStudio, react(), tailwindcss()],
    // Apps report the package's version to the host when they connect.
    define: { __PACKAGE_VERSION__: JSON.stringify(version) },
    resolve: {
      // playground-ui and the apps must share one copy of each context-bearing package.
      dedupe: ['react', 'react-dom', '@tanstack/react-query', '@mastra/react', '@mastra/client-js'],
    },
  };
}
