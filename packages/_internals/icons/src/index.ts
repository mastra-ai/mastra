import { z } from 'zod';

// Stored data holds these slugs, never glyph component names, so glyphs can
// change without migrating anything. The list is append-only: a stored slug
// must keep rendering after every release.
export const ICON_NAMES = [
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
] as const;

// An icon's color is one OKLCH hue in degrees; each theme sets the lightness
// and chroma, so any hue reads the same in both. No hue draws the icon neutral.
const iconHueSchema = z.number().int().min(0).max(359);

/** The hues the picker offers, taken from the palette's ramps. Any other hue is a custom color. */
export const ICON_HUES = {
  red: 24,
  orange: 44,
  amber: 70,
  green: 154,
  cyan: 181,
  blue: 256,
  purple: 294,
  pink: 356,
} as const;

export const iconAppearanceSchema = z.object({
  name: z.enum(ICON_NAMES),
  hue: iconHueSchema.optional(),
});

export type IconName = (typeof ICON_NAMES)[number];
export type IconAppearance = z.infer<typeof iconAppearanceSchema>;

// A host's UI and server ship on different cadences, so stored data can hold a
// name this build does not know: the host then draws its own default. A hue
// out of range still draws the glyph, in neutral.
const storedIconAppearanceSchema = iconAppearanceSchema.extend({
  hue: iconAppearanceSchema.shape.hue.catch(undefined),
});

export function parseIconAppearance(raw: unknown): IconAppearance | undefined {
  const parsed = storedIconAppearanceSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

// What a server accepts and stores. It checks the name's shape, never the list
// above, so a server older than the UI still saves a name that UI added.
export const storedIconFormatSchema = z
  .object({
    name: z
      .string()
      .max(64)
      .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Icon names are kebab-case slugs'),
    hue: iconHueSchema.optional(),
  })
  .strict();

export type StoredIcon = z.infer<typeof storedIconFormatSchema>;
