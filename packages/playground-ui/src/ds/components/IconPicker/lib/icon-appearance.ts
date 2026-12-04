import { z } from 'zod';

// Stored data holds these slugs, never glyph component names or CSS values, so
// glyphs and tokens can change without migrating anything. Both lists are
// append-only: a stored slug must keep rendering after every release.
export const ICON_COLORS = ['neutral', 'red', 'orange', 'amber', 'green', 'cyan', 'blue', 'purple', 'pink'] as const;

export const ICON_NAMES = [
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
