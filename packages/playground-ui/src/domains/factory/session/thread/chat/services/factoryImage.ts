import { drawsRoutingSwitch } from './routingSwitch';
import type { DataMessagePart } from '@/domains/chat/transcript/components/transcript-parts';

/** The part Factory's `factory_show_image` tool adds to a reply. */
export const FACTORY_IMAGE_PART_TYPE = 'data-factory-image';

const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export interface FactoryImage {
  src: string;
  filename: string;
  alt?: string;
}

/**
 * Parsed images by part data. The transcript asks about every part on each streamed token, and checking
 * a multi-megabyte base64 string each time would stall it; a part's data does not change once received.
 */
const parsed = new WeakMap<object, FactoryImage | null>();

/** The image a `data-factory-image` part carries, as a data URL, or null when the part is not one. */
export function parseFactoryImagePart(part: { type: string; data?: unknown }): FactoryImage | null {
  if (part.type !== FACTORY_IMAGE_PART_TYPE) return null;
  const data = part.data;
  if (data === null || typeof data !== 'object') return null;
  const cached = parsed.get(data);
  if (cached !== undefined) return cached;
  const image = parseImageData(data as Record<string, unknown>);
  parsed.set(data, image);
  return image;
}

function parseImageData({ filename, mediaType, data: base64, alt }: Record<string, unknown>): FactoryImage | null {
  if (typeof mediaType !== 'string' || !IMAGE_MEDIA_TYPES.has(mediaType)) return null;
  if (typeof base64 !== 'string' || !base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
  return {
    src: `data:${mediaType};base64,${base64}`,
    filename: typeof filename === 'string' && filename ? filename : 'image',
    ...(typeof alt === 'string' && alt ? { alt } : {}),
  };
}

export function drawsFactoryImage(part: DataMessagePart): boolean {
  return parseFactoryImagePart(part) !== null;
}

/** The `data-*` parts Factory draws in its transcript: images an agent showed, and routing switches. */
export function drawsFactoryDataPart(part: DataMessagePart): boolean {
  return drawsFactoryImage(part) || drawsRoutingSwitch(part);
}
