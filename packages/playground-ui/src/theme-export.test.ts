import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { compile } from 'tailwindcss';
import { resolveConfig } from 'vite';
import { describe, expect, it } from 'vitest';
import { BorderColors, Colors, ElementHueColors } from './ds/tokens/colors';
import { TextRoles } from './ds/tokens/fonts';
import { Shadows } from './ds/tokens/shadows';
import { Sizes } from './ds/tokens/sizes';

const pkgRoot = resolve(__dirname, '..');
const pkg = JSON.parse(readFileSync(resolve(pkgRoot, 'package.json'), 'utf8'));

const compileStylesheet = async (css: string, base: string) => {
  const config = await resolveConfig({ configFile: false, root: pkgRoot }, 'build');
  const resolveCss = config.createResolver({ conditions: ['style'], mainFields: ['style'] });
  return compile(css, {
    base,
    loadStylesheet: async (id, base) => {
      const path = await resolveCss(id, resolve(base, 'index.css'));
      if (!path) throw new Error(`Cannot resolve stylesheet: ${id}`);
      return { path, base: dirname(path), content: readFileSync(path, 'utf8') };
    },
    loadModule: async (id, base) => {
      const require = createRequire(resolve(base, 'package.json'));
      const path = require.resolve(id);
      return { path, base: dirname(path), module: require(path) };
    },
  });
};

const semanticTokens = [
  'background',
  'sidebar',
  'card',
  'popover',
  'dialog',
  'nested',
  'row',
  'field',
  'field-disabled',
  'muted',
  'foreground',
  'muted-foreground',
  'subtle-foreground',
  'placeholder',
  'border',
  'border-focus',
] as const;

const semanticAliases = {
  background: 'background-2',
  sidebar: 'background-1',
  card: 'background-3',
  popover: 'background-3',
  muted: 'gray-1',
  foreground: 'gray-10',
  'muted-foreground': 'gray-8',
  'subtle-foreground': 'gray-7',
  placeholder: 'gray-7',
} as const;

const parseVariables = (css: string) => {
  const variables = new Map<string, string>();

  for (const match of css.matchAll(/--([\w-]+):\s*([^;]+);/g)) {
    const name = match[1];
    const value = match[2]?.trim();
    if (name && value) variables.set(name, value);
  }

  return variables;
};

const inlineImports = (path: string): string =>
  readFileSync(path, 'utf8').replace(/@import\s+'(\.[^']+)';/g, (_, specifier: string) =>
    inlineImports(resolve(dirname(path), specifier)),
  );

// The theme ships as an entry importing one file per layer, so the declarations
// for a selector have to be gathered across the whole graph before being read.
const blocksOf = (css: string, selector: string) =>
  [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(new RegExp(`^${selector}\\s*\\{([^{}]*)\\}`, 'gm'))]
    .map(([, body = '']) => body)
    .join('\n');

const getThemeVariables = (themeCss: string) => {
  const darkVariables = parseVariables(blocksOf(themeCss, ':root'));
  const lightVariables = new Map([...darkVariables, ...parseVariables(blocksOf(themeCss, 'html\\.light'))]);

  return { darkVariables, lightVariables };
};

const resolveToken = (token: string, variables: Map<string, string>, seen: string[] = []): string => {
  if (seen.includes(token)) throw new Error(`Token cycle: ${[...seen, token].join(' -> ')}`);
  const value = variables.get(token);
  if (!value) throw new Error(`Missing token: ${token}`);

  return value.replace(/var\(--([\w-]+)\)/g, (_, reference: string) =>
    resolveToken(reference, variables, [...seen, token]),
  );
};

const oklchLightness = (value: string) => {
  const lightness = value.match(/^oklch\(([\d.]+)%?\s+0(?:\.0+)?(?:%|\s)/)?.[1];
  if (!lightness) throw new Error(`Expected an achromatic oklch value, received ${value}`);
  const parsed = Number(lightness);
  return value.startsWith(`oklch(${lightness}%`) ? parsed / 100 : parsed;
};

const oklchAlpha = (value: string) => {
  const alpha = value.match(/\/\s*([\d.]+)(%?)\s*\)/);
  if (!alpha) return 1;
  return alpha[2] === '%' ? Number(alpha[1]) / 100 : Number(alpha[1]);
};

const toSrgb = (lightness: number) => {
  const linear = lightness ** 3;
  return linear <= 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055;
};

const fromSrgb = (channel: number) =>
  (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4) ** (1 / 3);

// A translucent edge has no lightness of its own: it composites in sRGB over
// whatever it sits on, so its contrast has to be measured per surface.
const compositeLightness = (value: string, backgroundLightness: number) => {
  const alpha = oklchAlpha(value);
  if (alpha === 1) return oklchLightness(value);

  return fromSrgb(toSrgb(oklchLightness(value)) * alpha + toSrgb(backgroundLightness) * (1 - alpha));
};

const luminance = (lightness: number) => lightness ** 3;

const wcagContrast = (foreground: number, background: number) => {
  const [lighter = 0, darker = 0] = [luminance(foreground), luminance(background)].sort((left, right) => right - left);
  return (lighter + 0.05) / (darker + 0.05);
};

// Chromatic colours, for contrast over tinted fills: oklch → linear sRGB, then sRGB-gamma compositing (how a browser
// paints a translucent fill over its surface).
type Rgb = [number, number, number];

const parseOklch = (value: string): Rgb => {
  const parts = value.match(/^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)(?:deg)?/);
  if (!parts) throw new Error(`Expected an oklch value, received ${value}`);
  const [, l = '0', percent, c = '0', h = '0'] = parts;
  const lightness = percent ? Number(l) / 100 : Number(l);
  const hue = (Number(h) * Math.PI) / 180;
  const [a, b] = [Number(c) * Math.cos(hue), Number(c) * Math.sin(hue)];
  const lms = [
    (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3,
    (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3,
    (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3,
  ] as const;
  const linear: Rgb = [
    4.0767416621 * lms[0] - 3.3077115913 * lms[1] + 0.2309699292 * lms[2],
    -1.2684380046 * lms[0] + 2.6097574011 * lms[1] - 0.3413193965 * lms[2],
    -0.0041960863 * lms[0] - 0.7034186147 * lms[1] + 1.707614701 * lms[2],
  ];
  return linear.map(channel => Math.min(1, Math.max(0, channel))) as Rgb;
};

const toGamma = (channel: number) => (channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055);
const toLinear = (channel: number) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);

/** A badge fill is `color-mix(in oklab, <colour> N%, transparent)`: that colour at N% alpha over the surface. */
const compositeFill = (fill: string, surface: Rgb): Rgb => {
  const mix = fill.match(/^color-mix\(in oklab, (oklch\([^)]*\)) ([\d.]+)%, transparent\)$/);
  if (!mix) throw new Error(`Expected a translucent badge fill, received ${fill}`);
  const [, color = '', percent = '0'] = mix;
  const alpha = Number(percent) / 100;
  const rgb = parseOklch(color);
  return rgb.map((channel, index) =>
    toLinear(alpha * toGamma(channel) + (1 - alpha) * toGamma(surface[index] ?? 0)),
  ) as Rgb;
};

const relativeLuminance = ([r, g, b]: Rgb) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const rgbContrast = (foreground: Rgb, background: Rgb) => {
  const [lighter = 0, darker = 0] = [relativeLuminance(foreground), relativeLuminance(background)].sort(
    (left, right) => right - left,
  );
  return (lighter + 0.05) / (darker + 0.05);
};

const apcaContrast = (foreground: number, background: number) => {
  const clamp = (value: number) => (value < 0.022 ? value + (0.022 - value) ** 1.414 : value);
  const foregroundY = clamp(luminance(foreground));
  const backgroundY = clamp(luminance(background));

  if (backgroundY > foregroundY) {
    const contrast = (backgroundY ** 0.56 - foregroundY ** 0.57) * 1.14;
    return contrast < 0.1 ? 0 : (contrast - 0.027) * 100;
  }

  const contrast = (backgroundY ** 0.65 - foregroundY ** 0.62) * 1.14;
  return contrast > -0.1 ? 0 : (contrast + 0.027) * 100;
};

describe('theme.css export', () => {
  const themeEntry = readFileSync(resolve(pkgRoot, 'theme.css'), 'utf8');
  const themeCss = inlineImports(resolve(pkgRoot, 'theme.css'));
  const darkTheme = blocksOf(themeCss, ':root');
  const lightTheme = blocksOf(themeCss, 'html\\.light');
  const productionCss = readFileSync(resolve(pkgRoot, 'src/index.css'), 'utf8');

  it('ships raw (uncompiled) with the @theme directive intact', () => {
    expect(themeCss).toMatch(/@theme\s*\{/);
    expect(themeCss).toMatch(/:root\s*\{/);
    expect(themeCss).not.toMatch(/^\/\*!\s*tailwindcss/);
    expect(themeCss).not.toMatch(/\.bg-sidebar\b/);
  });

  it('keeps the Mastra brand palette fixed across theme modes', () => {
    const brand = parseVariables(blocksOf(themeCss, '@theme static'));
    for (const hue of ['green', 'orange', 'pink', 'purple', 'blue', 'red', 'yellow']) {
      expect(brand.get(`color-brand-${hue}`)).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(lightTheme).not.toMatch(/--color-brand-/);
  });

  it('generates the badge and status utilities', async () => {
    const compiler = await compileStylesheet("@import 'tailwindcss'; @import './theme.css';", pkgRoot);
    const css = compiler.build(['text-badge-green-foreground', 'bg-success-subtle']);
    for (const name of ['text-badge-green-foreground', 'bg-success-subtle']) expect(css).toContain(`.${name}`);
  });

  it('generates named chromatic utilities from the shared palette', async () => {
    const compiler = await compileStylesheet("@import 'tailwindcss'; @import './theme.css';", pkgRoot);
    const css = compiler.build([
      'text-span-agent',
      'bg-chart-blue',
      'stroke-chart-orange',
      'fill-span-tool',
      'bg-purple-300',
    ]);
    for (const [utility, property, token] of [
      ['text-span-agent', 'color', 'span-agent'],
      ['bg-chart-blue', 'background-color', 'chart-blue'],
      ['stroke-chart-orange', 'stroke', 'chart-orange'],
      ['fill-span-tool', 'fill', 'span-tool'],
      ['bg-purple-300', 'background-color', 'purple-300'],
    ]) {
      expect(css).toContain(`.${utility}`);
      expect(css).toContain(`${property}: var(--${token})`);
    }
  });

  it('exposes the background and gray foundation scales', () => {
    const darkColors = [
      ['background-1', 'oklch(0.173 0 0)'],
      ['background-2', 'oklch(0.1913 0 0)'],
      ['background-3', 'oklch(0.2393 0 0)'],
      ['gray-1', 'oklch(0.2931 0 0)'],
      ['gray-2', 'oklch(0.3211 0 0)'],
      ['gray-3', 'oklch(0.3485 0 0)'],
      ['gray-4', 'oklch(0.4 0 0)'],
      ['gray-5', 'oklch(0.47 0 0)'],
      ['gray-6', 'oklch(0.56 0 0)'],
      ['gray-7', 'oklch(0.7187 0 0)'],
      ['gray-8', 'oklch(0.7984 0 0)'],
      ['gray-9', 'oklch(0.8545 0 0)'],
      ['gray-10', 'oklch(0.9702 0 0)'],
    ];
    const lightColors = [
      ['background-1', 'oklch(0.9521 0 0)'],
      ['background-2', 'oklch(0.9821 0 0)'],
      ['background-3', 'oklch(1 0 0)'],
      ['gray-1', 'oklch(0.9431 0 0)'],
      ['gray-2', 'oklch(0.9189 0 0)'],
      ['gray-3', 'oklch(0.8945 0 0)'],
      ['gray-4', 'oklch(0.8452 0 0)'],
      ['gray-5', 'oklch(0.7604 0 0)'],
      ['gray-6', 'oklch(0.6201 0 0)'],
      ['gray-7', 'oklch(0.5521 0 0)'],
      ['gray-8', 'oklch(0.4568 0 0)'],
      ['gray-9', 'oklch(0.3867 0 0)'],
      ['gray-10', 'oklch(0.2264 0 0)'],
    ];

    for (const [token, value] of darkColors) {
      expect(darkTheme).toContain(`--${token}: ${value};`);
      expect(themeCss).not.toContain(`--color-${token}:`);
    }

    for (const [token, value] of lightColors) {
      expect(lightTheme).toContain(`--${token}: ${value};`);
    }

    const alphaTokens = [
      'gray-alpha-1',
      'gray-alpha-2',
      'gray-alpha-3',
      'gray-alpha-4',
      'gray-alpha-5',
      'gray-alpha-6',
      'gray-alpha-7',
      'gray-alpha-8',
      'gray-alpha-9',
      'gray-alpha-10',
    ];

    for (const token of alphaTokens) {
      expect(darkTheme).toContain(`--${token}: rgb(255 255 255 /`);
      expect(lightTheme).toContain(`--${token}: rgb(0 0 0 /`);
      expect(themeCss).not.toContain(`--color-${token}:`);
    }
  });

  it('defines the approved semantic alias graph in both themes', () => {
    const { darkVariables, lightVariables } = getThemeVariables(themeCss);

    for (const [token, reference] of Object.entries(semanticAliases)) {
      expect(darkVariables.get(token)).toBe(`var(--${reference})`);
      expect(lightVariables.get(token)).toBe(`var(--${reference})`);
    }

    for (const token of semanticTokens) {
      expect(() => resolveToken(token, darkVariables)).not.toThrow();
      expect(() => resolveToken(token, lightVariables)).not.toThrow();
      expect(themeCss).toContain(`--color-${token}: var(--${token});`);
    }
  });

  it('declares one interaction ladder for both themes, drawn from the tint', () => {
    const ladder = ['fill-subtle', 'fill', 'fill-hover', 'fill-active', 'fill-strong'];
    const boundaries = ['border', 'border-strong', 'border-hover'];

    for (const token of [...ladder, ...boundaries]) {
      expect(darkTheme).toContain(`--${token}: oklch(var(--fill-tint)`);
    }
    // Fills take their own alphas in light, boundaries don't.
    for (const token of ladder) expect(lightTheme).toContain(`--${token}: oklch(var(--fill-tint)`);
    for (const token of boundaries) expect(lightTheme).not.toContain(`--${token}:`);

    expect(darkTheme).toContain('--fill-tint: 97.02%');
    expect(lightTheme).toContain('--fill-tint: 22.64%');

    // Focus is the one rung that may not follow the tint: it is pinned to a
    // contrast floor, and shade at dark's alpha falls under it (see below).
    expect(darkTheme).toContain('--border-focus: oklch(var(--fill-tint) 0 0 / 40%)');
    expect(lightTheme).toContain('--border-focus: oklch(var(--fill-tint) 0 0 / 50%)');
  });

  // Two token sets that feed the same utility prefix cannot share a key. `overlay`
  // lived in both `Colors` and `Shadows`, so tailwind-merge read `shadow-overlay` as
  // a shadow *colour* and no call site could replace or cancel it — a `shadow-none`
  // beside it survived the merge and lost on source order instead.
  it('keeps one meaning per utility prefix across token namespaces', () => {
    const colorNames = new Set(Object.keys({ ...Colors, ...BorderColors }));

    expect(Object.keys(Shadows).filter(name => colorNames.has(name))).toEqual([]);
    expect(TextRoles.filter(name => colorNames.has(name))).toEqual([]);
  });

  // `TextRoles` is the whole reason `cn()` can treat `text-label` and `text-body` as one
  // conflict group. A role declared only in CSS is a class no merge can replace, and the
  // drift is silent at every call site.
  it('registers every text role with tailwind-merge, so cn() can resolve a conflict between two of them', () => {
    // `--text-meta--letter-spacing` and friends are modifiers on a role, not roles.
    const declared = [...themeCss.matchAll(/--text-([\w-]+):/g)]
      .map(([, name = '']) => name)
      .filter(name => !name.includes('--'));

    expect(declared.toSorted()).toEqual([...TextRoles].toSorted());
  });

  it('keeps display-lg a complete fixed-size role without changing display', () => {
    const variables = parseVariables(themeCss);
    expect(variables.get('text-display-lg')).toBe('1.75rem');
    expect(variables.get('text-display-lg--line-height')).toBe('2.25rem');
    expect(variables.get('text-display-lg--font-weight')).toBe('var(--font-weight-medium)');
    expect(variables.get('text-display-lg--letter-spacing')).toBe('-0.01em');
    expect(variables.get('text-display')).toBe('1.375rem');
    expect(variables.get('text-display--line-height')).toBe('1.75rem');
    expect(variables.get('text-display--font-weight')).toBe('var(--font-weight-medium)');
    expect(variables.get('text-display--letter-spacing')).toBe('-0.01em');
  });

  it('gives text roles two weights, regular 465 and strong 515', () => {
    const variables = parseVariables(themeCss);
    expect(variables.get('font-weight-normal')).toBe('465');
    expect(variables.get('font-weight-medium')).toBe('515');
    for (const role of ['body', 'body-sm', 'caption', 'lead', 'menu']) {
      expect(variables.get(`text-${role}--font-weight`), role).toBe('var(--font-weight-normal)');
    }
    for (const role of ['label', 'column', 'eyebrow', 'meta', 'subheading', 'heading', 'title']) {
      expect(variables.get(`text-${role}--font-weight`), role).toBe('var(--font-weight-medium)');
    }
  });

  // The rim has to be assembled by the utility, on the element. A custom property
  // holding `var(--surface-rim)` is substituted once where it is declared — the
  // root — so every descendant inherits a finished string and a focused field
  // could never repaint its own edge.
  it('assembles both elevations on the element, rim from its own token', async () => {
    const compiler = await compileStylesheet(productionCss, resolve(pkgRoot, 'src'));
    const output = compiler.build(['shadow-raised', 'shadow-overlay']);

    for (const [elevation, rimToken] of [
      ['raised', 'surface-rim'],
      ['overlay', 'overlay-rim'],
    ]) {
      const rim = `inset 0 0 0 1px var(--${rimToken})`;
      const tint = 'inset 0 0 0 9999px var(--surface-tint)';
      expect(output).toContain(`box-shadow: ${rim}, ${tint}, var(--elevation-${elevation});`);
      for (const theme of [darkTheme, lightTheme]) {
        expect(theme).toMatch(new RegExp(`--elevation-${elevation}:`));
      }
    }

    for (const token of ['surface-rim', 'overlay-rim']) expect(darkTheme).toContain(`--${token}:`);
  });

  it('exports semantic tokens to TypeScript consumers', () => {
    const exportedColors = { ...Colors, ...BorderColors };

    for (const token of semanticTokens) {
      expect(exportedColors[token]).toBe(`var(--${token})`);
    }
  });

  it('keeps foundations out of TypeScript and Tailwind exports', () => {
    const colorSource = readFileSync(resolve(pkgRoot, 'src/ds/tokens/colors.ts'), 'utf8');

    for (const token of [
      'background-1',
      'background-2',
      'background-3',
      ...Array.from({ length: 10 }, (_, index) => `gray-${index + 1}`),
      ...Array.from({ length: 10 }, (_, index) => `gray-alpha-${index + 1}`),
    ]) {
      expect(themeCss).not.toContain(`--color-${token}:`);
      expect(colorSource).not.toContain(`var(--${token})`);
    }
  });

  it('compiles utilities that resolve semantic tokens on the styled element', async () => {
    const compiler = await compileStylesheet(productionCss, resolve(pkgRoot, 'src'));
    const candidates = semanticTokens.flatMap(token => [
      `bg-${token}`,
      `text-${token}`,
      `border-${token}`,
      `ring-${token}`,
    ]);
    const output = compiler.build(candidates);

    for (const token of semanticTokens) {
      for (const [prefix, property] of [
        ['bg', 'background-color'],
        ['text', 'color'],
        ['border', 'border-color'],
        ['ring', '--tw-ring-color'],
      ]) {
        expect(output).toMatch(new RegExp(`\\.${prefix}-${token} \\{\\s*${property}: var\\(--${token}\\)`));
      }
    }
  });

  it('floors typed text at 16px on touch screens only, over any role or variant on the field', async () => {
    const compiler = await compileStylesheet(productionCss, resolve(pkgRoot, 'src'));
    const output = compiler.build(['zoom-safe-text']);

    expect(output).toMatch(
      /@media \(pointer: coarse\) \{\s*\.zoom-safe-text \{\s*font-size: 16px !important;\s*\}\s*\}/,
    );
    expect(output.match(/\.zoom-safe-text \{/g)).toHaveLength(1);
  });

  it('registers semantic utilities and their :root defaults in the shared bundle', async () => {
    const compiler = await compileStylesheet(productionCss, resolve(pkgRoot, 'src'));
    const output = compiler.build(semanticTokens.map(token => `bg-${token}`));

    for (const token of semanticTokens) {
      expect(output).toContain(`.bg-${token} {`);
      expect(output).toContain(`--${token}:`);
    }
  });

  it('keeps the focus ring over its 3:1 floor on every neutral product surface', () => {
    const { darkVariables, lightVariables } = getThemeVariables(themeCss);

    for (const variables of [darkVariables, lightVariables]) {
      const ring = resolveToken('border-focus', variables);
      for (const background of ['sidebar', 'background', 'card', 'muted']) {
        const backgroundLightness = oklchLightness(resolveToken(background, variables));
        const ringLightness = compositeLightness(ring, backgroundLightness);
        expect(wcagContrast(ringLightness, backgroundLightness)).toBeGreaterThanOrEqual(3);
      }
    }
  });

  // `sizes.ts` is the TypeScript mirror of the named spacing rungs, and
  // `tw-merge-config.ts` uses it as the whole named spacing scale: a rung
  // missing here silently stops `h-<rung>` from merging. Nothing derived the
  // two from one another, which is how `control-lg` came to say 1.75rem while the
  // CSS said 2rem, and how `icon-smd` existed only in CSS.
  it('mirrors every size rung between theme.css and the TypeScript scale', () => {
    const themeBlock = blocksOf(themeCss, '@theme(?: inline)?');

    for (const [rung, value] of Object.entries(Sizes)) {
      expect(themeBlock).toContain(`--spacing-${rung}: ${value};`);
    }

    for (const [, rung = ''] of themeBlock.matchAll(/--spacing-([a-z][\w-]*):/g)) {
      expect(Object.hasOwn(Sizes, rung), `--spacing-${rung} is declared but missing from sizes.ts`).toBe(true);
    }
  });

  // A rung declared in a per-utility namespace resolves for that utility only, so
  // `h-icon-md` would work while `w-icon-md` silently dropped. Every size utility
  // reads `--spacing-*`, so one declaration per rung serves all of them.
  it('declares every size rung in the spacing namespace alone', () => {
    const strayNamespaces = [
      ...themeCss.matchAll(/^\s*(--(?:min-|max-)?(?:height|width)-[\w-]+|--container-[\w-]+):/gm),
    ];

    expect(strayNamespaces.map(([, declaration]) => declaration)).toEqual([]);
  });

  // A `var()` inside an arbitrary value (`max-h-[min(var(--spacing-dropdown),60dvh)]`) is opaque
  // to Tailwind: nothing resolves it against the token registry, and an undefined custom property
  // with no fallback invalidates the whole declaration at computed-value time — the style vanishes
  // in silence. Renaming `--max-height-dropdown` did exactly that to every popup's height cap while
  // typecheck, the whole suite and the rendered stories all stayed green. Only fallback-less
  // references can fail this way: `var(--x, 60dvh)` degrades to its fallback by construction.
  it('declares every custom property the source references without a fallback', () => {
    // Base UI writes these on the element it owns, so no declaration exists to find here.
    const runtimeProperties = new Set([
      '--available-height',
      '--anchor-width',
      '--transform-origin',
      '--active-tab-left',
      '--active-tab-width',
      '--active-tab-height',
      '--collapsible-panel-height',
    ]);

    const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

    const sourceRoot = resolve(pkgRoot, 'src');
    const sources = readdirSync(sourceRoot, { recursive: true, encoding: 'utf8' })
      .filter(entry => /\.(css|ts|tsx)$/.test(entry))
      .map(entry => stripComments(readFileSync(resolve(sourceRoot, entry), 'utf8')));

    const declared = new Set<string>();
    const references = new Map<string, number>();

    for (const source of [stripComments(themeCss), ...sources]) {
      for (const [, property = ''] of source.matchAll(/(--[a-zA-Z][\w-]*)\s*:/g)) declared.add(property);
      // Written from JS as a style key: `style={{ '--bar-width': width }}`.
      for (const [, property = ''] of source.matchAll(/['"`](--[a-zA-Z][\w-]*)['"`]/g)) declared.add(property);
      for (const [, property = '', terminator] of source.matchAll(/var\((--[a-zA-Z][\w-]*)\s*([,)])/g)) {
        if (terminator === ')') references.set(property, (references.get(property) ?? 0) + 1);
      }
    }

    const undeclared = [...references.keys()].filter(
      // Tailwind declares its own `--tw-*` internals in the compiled output, not in source.
      property => !declared.has(property) && !runtimeProperties.has(property) && !property.startsWith('--tw-'),
    );

    expect(undeclared).toEqual([]);
    expect(references.size).toBeGreaterThan(100);
  });

  // Both tones carry content at 12-13px, so both are held to APCA's body-text level (Lc 60).
  const apcaFloor: Record<string, number> = { foreground: 60, 'muted-foreground': 60 };

  it('meets text contrast gates on every neutral product surface', () => {
    const { darkVariables, lightVariables } = getThemeVariables(themeCss);

    for (const variables of [darkVariables, lightVariables]) {
      for (const [foreground, floor] of Object.entries(apcaFloor)) {
        const foregroundLightness = oklchLightness(resolveToken(foreground, variables));

        for (const background of ['sidebar', 'background', 'card', 'muted']) {
          const backgroundLightness = oklchLightness(resolveToken(background, variables));
          expect(wcagContrast(foregroundLightness, backgroundLightness)).toBeGreaterThanOrEqual(4.5);
          expect(Math.abs(apcaContrast(foregroundLightness, backgroundLightness))).toBeGreaterThanOrEqual(floor);
        }
      }
    }
  });

  it('keeps placeholder text perceivable on every neutral product surface', () => {
    const { darkVariables, lightVariables } = getThemeVariables(themeCss);

    for (const variables of [darkVariables, lightVariables]) {
      const placeholderLightness = oklchLightness(resolveToken('placeholder', variables));

      for (const background of ['sidebar', 'background', 'card', 'muted']) {
        const backgroundLightness = oklchLightness(resolveToken(background, variables));
        expect(wcagContrast(placeholderLightness, backgroundLightness)).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('resolves chromatic roles to opaque values in both themes', () => {
    const { darkVariables, lightVariables } = getThemeVariables(themeCss);
    const roles =
      /^(?:destructive|warning|success|info)-(?:subtle|edge|indicator|subtle-foreground)$|^product-|^chart-(?:blue|blue-deep|amber|green|purple|orange|pink|red|sequential-[1-5])$|^span-(?!type-)|^syntax-(?:string|keyword|literal|name|link)$/;

    for (const variables of [darkVariables, lightVariables]) {
      const tokens = [...variables.keys()].filter(name => roles.test(name));
      expect(tokens.length).toBe(63);
      for (const token of tokens) {
        const value = resolveToken(token, variables);
        // A tint mixed into a surface is opaque when every colour in the mix is.
        const colors = value.startsWith('color-mix(') ? [...value.matchAll(/oklch\([^)]*\)/g)].map(m => m[0]) : [value];
        expect(value).not.toContain('transparent');
        expect(colors.length).toBeGreaterThan(0);
        for (const color of colors) {
          expect(color).toMatch(/^oklch\(/);
          expect(oklchAlpha(color)).toBe(1);
        }
      }
    }
    expect(resolveToken('success-subtle', darkVariables)).not.toBe(resolveToken('success-subtle', lightVariables));
    expect(resolveToken('chart-blue', darkVariables)).not.toBe(resolveToken('chart-blue', lightVariables));
    expect(resolveToken('syntax-string', darkVariables)).not.toBe(resolveToken('syntax-string', lightVariables));
  });

  it('keeps the brand green indicator readable as text on light surfaces', () => {
    const { lightVariables } = getThemeVariables(themeCss);
    const brandGreen = resolveToken('brand-green-indicator', lightVariables);
    const brandLightness = Number(brandGreen.match(/^oklch\(([\d.]+)\s/)?.[1]);

    expect(oklchAlpha(brandGreen)).toBe(1);
    for (const background of ['background', 'card']) {
      const backgroundLightness = oklchLightness(resolveToken(background, lightVariables));
      expect(wcagContrast(brandLightness, backgroundLightness)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps every badge label at 4.5:1 over its fill, on the page and on a card, in both themes', () => {
    const { darkVariables, lightVariables } = getThemeVariables(themeCss);
    // Each badge fill with the label token drawn on it (see Badge.tsx): the hue's own ink, and for amber also the
    // warning ink that `variant="warning"` uses.
    const pairs = [
      ...['green', 'red', 'amber', 'blue', 'purple', 'orange', 'cyan', 'pink'].map(hue => [
        hue,
        `badge-${hue}-foreground`,
      ]),
      ['amber', 'warning-foreground'],
    ];

    for (const variables of [darkVariables, lightVariables]) {
      for (const [hue, ink] of pairs) {
        const foreground = parseOklch(resolveToken(ink, variables));
        for (const surface of ['background', 'card']) {
          const surfaceRgb = parseOklch(resolveToken(surface, variables));
          for (const emphasis of ['subtle', 'strong']) {
            const fill = compositeFill(resolveToken(`badge-${hue}-${emphasis}`, variables), surfaceRgb);
            expect(
              rgbContrast(foreground, fill),
              `${ink} on badge-${hue}-${emphasis} over ${surface}`,
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    }
  });

  it('keeps status inks that are set as text at 4.5:1 on the page and on a card, in both themes', () => {
    const { darkVariables, lightVariables } = getThemeVariables(themeCss);
    // Field errors, warning copy, and success/info icons that double as inline status text.
    const inks = ['destructive-foreground', 'warning-foreground', 'success-indicator', 'info-indicator'];

    for (const variables of [darkVariables, lightVariables]) {
      for (const ink of inks) {
        const foreground = parseOklch(resolveToken(ink, variables));
        for (const surface of ['background', 'card']) {
          const background = parseOklch(resolveToken(surface, variables));
          expect(rgbContrast(foreground, background), `${ink} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it('registers every @theme color with tailwind-merge, so cn() can resolve a conflict between two of them', () => {
    const exported = new Set([...Object.keys({ ...Colors, ...BorderColors }), ...ElementHueColors]);
    const themed = [...themeCss.matchAll(/--color-([\w-]+):/g)]
      .map(([, name = '']) => name)
      .filter(name => !name.endsWith('*'));

    expect(themed.length).toBeGreaterThan(50);
    expect(themed.filter(name => !exported.has(name))).toEqual([]);
  });

  // A layer left out of `files` publishes an entry whose @import resolves to
  // nothing, and every consumer's Tailwind build loses the tokens in it.
  it('ships the theme layer, and every file it imports, as raw stylesheets', () => {
    expect(pkg.exports['./theme.css']).toBe('./theme.css');
    expect(pkg.exports['./theme.css']).not.toContain('dist');
    expect(pkg.files).toContain('theme.css');

    const layers = [...themeEntry.matchAll(/@import\s+'\.\/([^']+)';/g)].map(([, path = '']) => path);

    expect(layers.length).toBeGreaterThan(0);
    for (const layer of layers) {
      expect(existsSync(resolve(pkgRoot, layer))).toBe(true);
      expect(pkg.files.some((entry: string) => layer.startsWith(`${entry}/`) || layer === entry)).toBe(true);
    }
  });

  it('ships a sources entry that points a consumer Tailwind build at the compiled components', async () => {
    expect(pkg.exports['./sources.css']).toBe('./sources.css');
    expect(pkg.files).toContain('sources.css');

    const compiler = await compileStylesheet("@import 'tailwindcss'; @import './sources.css';", pkgRoot);
    const scannedPatterns = compiler.sources.map(source => resolve(source.base, source.pattern));

    expect(scannedPatterns).toContain(resolve(pkgRoot, 'dist/**/*.js'));
    expect(pkg.files).toContain('dist');
  });

  // One file feeds both the library build (`src/index.css`) and an app compiling its own
  // sheet, so a rule can only land in both. It must not scan `dist` itself: the library
  // build would then watch its own output. The plugin and the animation sheet resolve
  // from this package's dependencies, which is what an app's Tailwind sees in node_modules.
  it('ships the components entry raw, shared with the library build, with every file it imports', async () => {
    expect(pkg.exports['./components.css']).toBe('./components.css');
    expect(pkg.files).toContain('components.css');
    expect(productionCss.trim().split('\n')).toEqual(["@import 'tailwindcss';", "@import '../components.css';"]);

    const componentsEntry = readFileSync(resolve(pkgRoot, 'components.css'), 'utf8');
    const imports = [...componentsEntry.matchAll(/@import\s+'\.\/([^']+)';/g)].map(([, path = '']) => path);

    expect(imports).toContain('theme.css');
    expect(imports).not.toContain('sources.css');
    for (const path of imports) {
      expect(existsSync(resolve(pkgRoot, path))).toBe(true);
      expect(pkg.files.some((entry: string) => path.startsWith(`${entry}/`) || path === entry)).toBe(true);
    }
    for (const dependency of ['@tailwindcss/typography', 'tw-animate-css']) {
      expect(pkg.dependencies[dependency]).toBeDefined();
    }

    const compiler = await compileStylesheet("@import 'tailwindcss'; @import './components.css';", pkgRoot);
    const output = compiler.build(['shadow-raised', 'state-layer', 'prose', 'animate-in', 'bg-field', 'dark:invert']);

    expect(compiler.sources).toEqual([]);
    for (const utility of ['shadow-raised', 'prose', 'animate-in', 'bg-field']) {
      expect(output).toContain(`.${utility} {`);
    }
    // Only states, no resting rule.
    expect(output).toMatch(/\.state-layer:not\([^)]*\):hover/);
    expect(output).toContain('.dark\\:invert:is(.dark *)');
    expect(output).toContain('--syntax-string: var(--green-300)');
  });
});
