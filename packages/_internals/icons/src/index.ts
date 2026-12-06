import { z } from 'zod';

// Stored data holds these slugs, never glyph component names or CSS values, so
// glyphs and tokens can change without migrating anything. Both lists are
// append-only: a stored slug must keep rendering after every release.
export const ICON_COLORS = ['neutral', 'red', 'orange', 'amber', 'green', 'cyan', 'blue', 'purple', 'pink'] as const;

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

export const iconAppearanceSchema = z.object({
  name: z.enum(ICON_NAMES),
  color: z.enum(ICON_COLORS),
});

export type IconName = (typeof ICON_NAMES)[number];
export type IconColor = (typeof ICON_COLORS)[number];
export type IconAppearance = z.infer<typeof iconAppearanceSchema>;

// A host's UI and server ship on different cadences, so stored data can hold a
// name or color this build does not know. An unknown color still draws the
// glyph; an unknown name leaves the host to draw its own default.
const storedIconAppearanceSchema = iconAppearanceSchema.extend({
  color: iconAppearanceSchema.shape.color.catch('neutral'),
});

export function parseIconAppearance(raw: unknown): IconAppearance | undefined {
  const parsed = storedIconAppearanceSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

// What a server accepts and stores. It checks the shape, never the lists above,
// so a server older than the UI still saves a name that UI added.
export const storedIconFormatSchema = z
  .object({
    name: z.string().max(64).regex(SLUG, 'Icon names are kebab-case slugs'),
    color: z.string().max(32).regex(SLUG, 'Icon colors are kebab-case slugs'),
  })
  .strict();

export type StoredIcon = z.infer<typeof storedIconFormatSchema>;
