import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const LAYER_ORDER = '@layer properties, theme, base, components, utilities;';

const themeRoot = resolve(__dirname, '..');
const themeFiles = ['theme.css', ...readdirSync(join(themeRoot, 'theme')).map(file => join('theme', file))];

/** Names declared in `@theme inline` blocks. Utilities inline their values, so Tailwind emits them only when its own
 *  input references them; a component stylesheet is loaded beside that sheet, not through it. */
const inlineThemeAliases = () =>
  themeFiles.flatMap(file =>
    [...readFileSync(join(themeRoot, file), 'utf8').matchAll(/@theme inline\s*\{([^}]*)\}/g)].flatMap(([, body]) =>
      [...body!.matchAll(/(--[\w-]+)\s*:/g)].map(([, name]) => name!),
    ),
  );

const componentStylesheets = () =>
  readdirSync(__dirname, { recursive: true, encoding: 'utf8' }).filter(path => path.endsWith('.css'));

const firstLayerRule = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '').match(/@layer[^;{]*[;{]/)?.[0];

describe('component stylesheets', () => {
  it('declare the full layer order before opening a layer, so preflight never outranks them', () => {
    const misordered = componentStylesheets().filter(path => {
      const first = firstLayerRule(readFileSync(join(__dirname, path), 'utf8'));
      return first !== undefined && first !== LAYER_ORDER;
    });

    expect(misordered).toEqual([]);
  });

  it('read theme tokens, not the inline aliases an app may never emit', () => {
    const aliases = inlineThemeAliases();
    expect(aliases).toContain('--color-muted-foreground');
    const pattern = new RegExp(`var\\((${aliases.join('|')})(?![\\w-])`, 'g');

    const uses = componentStylesheets().flatMap(path =>
      [...readFileSync(join(__dirname, path), 'utf8').matchAll(pattern)].map(([, name]) => `${path}: ${name}`),
    );

    expect(uses).toEqual([]);
  });
});
