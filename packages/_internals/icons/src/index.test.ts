import { describe, expect, it } from 'vitest';
import { ICON_HUES, ICON_NAMES, iconAppearanceSchema, parseIconAppearance, storedIconFormatSchema } from './index';

// Every slug that has ever shipped. Stored data refers to these, so each must
// stay in the vocabulary forever. Add new slugs here when they ship; never remove one.
const SHIPPED_ICON_NAMES = [
  'agents',
  'archive',
  'audio',
  'basket',
  'bell',
  'blocks',
  'book',
  'bot',
  'box',
  'brain',
  'branch',
  'bug',
  'buildings',
  'burst',
  'calculator',
  'calendar',
  'camera',
  'chart',
  'chat',
  'checklist',
  'chip',
  'circle-arrow',
  'circle-check',
  'circle-dashed',
  'circle-x',
  'clock',
  'cloud',
  'code',
  'code-tree',
  'coins',
  'compass',
  'components',
  'console',
  'credit-card',
  'dashboard',
  'dice',
  'dollar',
  'earth',
  'email',
  'eye',
  'file',
  'fingerprint',
  'fire',
  'flag',
  'folder',
  'fork',
  'gantt',
  'gauge',
  'gear',
  'gift',
  'globe',
  'graduate-cap',
  'hammer',
  'hand',
  'hash',
  'history',
  'home',
  'hourglass',
  'images',
  'inbox',
  'infinity',
  'kanban',
  'key',
  'keyboard',
  'lab',
  'laptop',
  'law',
  'layers',
  'library',
  'lifebuoy',
  'lightbulb',
  'line-chart',
  'lock',
  'magic-wand',
  'map',
  'map-pin',
  'merge-request',
  'microphone',
  'moon',
  'package',
  'paperclip',
  'pencil',
  'persona',
  'phone',
  'pin',
  'plugin',
  'progress-half',
  'progress-quarter',
  'pull-request',
  'puzzle',
  'radar',
  'receipt',
  'rocket',
  'ruler',
  'scissors',
  'script',
  'send',
  'server',
  'shield',
  'signal',
  'siren',
  'smile',
  'snowflake',
  'sparkles',
  'star',
  'stopwatch',
  'storage',
  'sun',
  'table',
  'tag',
  'target',
  'threads',
  'ticket',
  'todos',
  'tools',
  'train',
  'trophy',
  'user',
  'users',
  'video',
  'wallet',
  'webhook',
  'zap',
];

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

describe('parseIconAppearance', () => {
  it('reads a known name and hue', () => {
    expect(parseIconAppearance({ name: 'rocket', hue: 44 })).toEqual({ name: 'rocket', hue: 44 });
  });

  it('drops keys it does not own', () => {
    expect(parseIconAppearance({ name: 'rocket', hue: 44, glyph: 'IconRocket' })).toEqual({ name: 'rocket', hue: 44 });
  });

  it.each([
    ['a missing hue', { name: 'rocket' }],
    ['a hue out of range', { name: 'rocket', hue: 360 }],
    ['a fractional hue', { name: 'rocket', hue: 44.5 }],
    ['a color name', { name: 'rocket', hue: 'orange' }],
  ])('draws %s as neutral', (_case, raw) => {
    expect(parseIconAppearance(raw)).toEqual({ name: 'rocket' });
  });

  it.each([
    ['an unknown name', { name: 'unicorn', hue: 44 }],
    ['a missing name', { hue: 44 }],
    ['a non-string name', { name: 42, hue: 44 }],
    ['null', null],
    ['undefined', undefined],
    ['a string', 'rocket'],
    ['an array', ['rocket', 44]],
  ])('leaves %s to the host default', (_case, raw) => {
    expect(parseIconAppearance(raw)).toBeUndefined();
  });
});

describe('iconAppearanceSchema', () => {
  it('rejects a hue out of range, so forms only save drawable values', () => {
    expect(iconAppearanceSchema.safeParse({ name: 'rocket', hue: 400 }).success).toBe(false);
  });

  it('rejects an unknown name', () => {
    expect(iconAppearanceSchema.safeParse({ name: 'unicorn', hue: 44 }).success).toBe(false);
  });
});

describe('icon vocabulary', () => {
  it('names every icon with a unique kebab-case slug', () => {
    expect(ICON_NAMES.filter(name => !SLUG.test(name))).toEqual([]);
    expect(new Set(ICON_NAMES).size).toBe(ICON_NAMES.length);
  });

  it('keeps every shipped icon name, so stored icons keep rendering', () => {
    const names: readonly string[] = ICON_NAMES;
    expect(SHIPPED_ICON_NAMES.filter(name => !names.includes(name))).toEqual([]);
  });

  it('offers each preset hue once, inside the stored range', () => {
    const hues = Object.values(ICON_HUES);
    expect(hues.every(hue => iconAppearanceSchema.safeParse({ name: 'rocket', hue }).success)).toBe(true);
    expect(new Set(hues).size).toBe(hues.length);
  });
});

describe('storedIconFormatSchema', () => {
  it('accepts a well-formed name this build does not know, so an older server saves a newer UI icon', () => {
    expect(storedIconFormatSchema.parse({ name: 'unicorn-2', hue: 200 })).toEqual({ name: 'unicorn-2', hue: 200 });
  });

  it('accepts an icon without a hue', () => {
    expect(storedIconFormatSchema.parse({ name: 'rocket' })).toEqual({ name: 'rocket' });
  });

  it.each([
    ['a name with spaces', { name: 'big rocket', hue: 44 }],
    ['an uppercase name', { name: 'Rocket', hue: 44 }],
    ['a component name', { name: 'IconRocket', hue: 44 }],
    ['an empty name', { name: '', hue: 44 }],
    ['a name over 64 characters', { name: 'a'.repeat(65), hue: 44 }],
    ['a color name', { name: 'rocket', hue: 'orange' }],
    ['a negative hue', { name: 'rocket', hue: -1 }],
    ['a hue of 360', { name: 'rocket', hue: 360 }],
    ['a fractional hue', { name: 'rocket', hue: 44.5 }],
    ['an extra key', { name: 'rocket', hue: 44, size: 'lg' }],
  ])('rejects %s', (_case, raw) => {
    expect(storedIconFormatSchema.safeParse(raw).success).toBe(false);
  });

  it('accepts the longest name and the hue bounds', () => {
    expect(storedIconFormatSchema.safeParse({ name: 'a'.repeat(64), hue: 0 }).success).toBe(true);
    expect(storedIconFormatSchema.safeParse({ name: 'rocket', hue: 359 }).success).toBe(true);
  });
});
