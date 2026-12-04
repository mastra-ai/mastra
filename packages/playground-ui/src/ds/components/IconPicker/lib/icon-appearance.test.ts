import { describe, expect, it } from 'vitest';
import { ICON_COLORS, ICON_NAMES, iconAppearanceSchema, parseIconAppearance } from './icon-appearance';

// Every slug that has ever shipped. Stored data refers to these, so each must
// stay in the vocabulary forever. Add new slugs here when they ship; never remove one.
const SHIPPED_ICON_NAMES = [
  'agents',
  'archive',
  'bell',
  'book',
  'bot',
  'box',
  'brain',
  'branch',
  'bug',
  'buildings',
  'calendar',
  'chart',
  'chat',
  'checklist',
  'chip',
  'clock',
  'cloud',
  'code',
  'coins',
  'compass',
  'fire',
  'flag',
  'folder',
  'gauge',
  'gift',
  'globe',
  'graduate-cap',
  'hammer',
  'hash',
  'home',
  'inbox',
  'kanban',
  'key',
  'lab',
  'law',
  'layers',
  'lightbulb',
  'lock',
  'magic-wand',
  'map-pin',
  'package',
  'pull-request',
  'puzzle',
  'radar',
  'rocket',
  'script',
  'server',
  'shield',
  'siren',
  'sparkles',
  'star',
  'target',
  'threads',
  'ticket',
  'trophy',
  'user',
  'users',
  'wallet',
  'webhook',
  'zap',
];

const SHIPPED_ICON_COLORS = ['neutral', 'red', 'orange', 'amber', 'green', 'cyan', 'blue', 'purple', 'pink'];

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

describe('parseIconAppearance', () => {
  it('reads a known name and color', () => {
    expect(parseIconAppearance({ name: 'rocket', color: 'orange' })).toEqual({ name: 'rocket', color: 'orange' });
  });

  it('drops keys it does not own', () => {
    expect(parseIconAppearance({ name: 'rocket', color: 'orange', glyph: 'IconRocket' })).toEqual({
      name: 'rocket',
      color: 'orange',
    });
  });

  it('draws an unknown color as neutral', () => {
    expect(parseIconAppearance({ name: 'rocket', color: 'teal' })).toEqual({ name: 'rocket', color: 'neutral' });
  });

  it('draws a missing or non-string color as neutral', () => {
    expect(parseIconAppearance({ name: 'rocket' })).toEqual({ name: 'rocket', color: 'neutral' });
    expect(parseIconAppearance({ name: 'rocket', color: 3 })).toEqual({ name: 'rocket', color: 'neutral' });
  });

  it.each([
    ['an unknown name', { name: 'unicorn', color: 'orange' }],
    ['a missing name', { color: 'orange' }],
    ['a non-string name', { name: 42, color: 'orange' }],
    ['null', null],
    ['undefined', undefined],
    ['a string', 'rocket'],
    ['an array', ['rocket', 'orange']],
  ])('leaves %s to the host default', (_case, raw) => {
    expect(parseIconAppearance(raw)).toBeUndefined();
  });
});

describe('iconAppearanceSchema', () => {
  it('rejects an unknown color, so forms only save known values', () => {
    expect(iconAppearanceSchema.safeParse({ name: 'rocket', color: 'teal' }).success).toBe(false);
  });

  it('rejects an unknown name', () => {
    expect(iconAppearanceSchema.safeParse({ name: 'unicorn', color: 'orange' }).success).toBe(false);
  });
});

describe('icon vocabulary', () => {
  it('names every icon with a unique kebab-case slug', () => {
    expect(ICON_NAMES.filter(name => !SLUG.test(name))).toEqual([]);
    expect(new Set(ICON_NAMES).size).toBe(ICON_NAMES.length);
  });

  it('names every color with a unique slug', () => {
    expect(ICON_COLORS.filter(color => !SLUG.test(color))).toEqual([]);
    expect(new Set(ICON_COLORS).size).toBe(ICON_COLORS.length);
  });

  it('keeps every shipped icon name, so stored icons keep rendering', () => {
    const names: readonly string[] = ICON_NAMES;
    expect(SHIPPED_ICON_NAMES.filter(name => !names.includes(name))).toEqual([]);
  });

  it('keeps every shipped color', () => {
    const colors: readonly string[] = ICON_COLORS;
    expect(SHIPPED_ICON_COLORS.filter(color => !colors.includes(color))).toEqual([]);
  });
});
