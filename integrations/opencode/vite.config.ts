import { readFileSync, writeFileSync } from 'node:fs';
import { defineConfig } from 'vite';

// The desktop part (`./gui-experimental`): the folder OpenCode Desktop reads, with the manifest and
// one CommonJS `init.js`. The app's script engine has no node_modules, so everything is bundled but
// the two modules the app provides.
const OUT = 'dist/gui';

export default defineConfig({
  build: {
    outDir: OUT,
    emptyOutDir: true,
    lib: { entry: 'src/gui/index.ts', formats: ['cjs'], fileName: () => 'init.js' },
    // The newest syntax the engine takes (writing-a-plugin.md, section 9, in OpenCode).
    target: 'es2021',
    // Readable in the app's plugin console.
    minify: false,
    rolldownOptions: {
      external: ['@opencode/plugin', '@opencode/ui'],
      // The app reads `module.exports`.
      output: { exports: 'default' },
    },
  },
  plugins: [
    {
      name: 'plugin-manifest',
      writeBundle() {
        const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
        writeFileSync(
          `${OUT}/plugin.toml`,
          readFileSync('src/gui/plugin.toml', 'utf8').replace('{{version}}', version),
        );
      },
    },
  ],
});
