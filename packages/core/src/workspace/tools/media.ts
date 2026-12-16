/**
 * Shared media-result helpers for workspace tools.
 *
 * Tools that surface binary media (read_file for media files, the computer
 * screenshot tools) return a MediaToolResult so `toModelOutput` can present
 * the media as a native image/file part while only the `text` header is kept
 * in the stored/displayed result.
 */

/**
 * Internal marker on the tool's result that signals to `toModelOutput`
 * that the payload should be surfaced to the model as a media part (image or
 * binary file) rather than as plain text. We attach this on a wrapper object
 * but only the `text` field is shown to the model (via toModelOutput); the
 * marker is stripped before it ever reaches the model.
 *
 * The shape is intentionally JSON-serialisable so it round-trips through
 * storage layers that snapshot tool results.
 */
export type MediaToolResult = {
  __workspaceMedia: true;
  text: string;
  mediaType: string;
  data: string;
};

export function isMediaToolResult(value: unknown): value is MediaToolResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>).__workspaceMedia === true &&
    typeof (value as Record<string, unknown>).text === 'string' &&
    typeof (value as Record<string, unknown>).mediaType === 'string' &&
    typeof (value as Record<string, unknown>).data === 'string'
  );
}

/**
 * Default mime types surfaced to the model as media parts. The list is
 * intentionally the intersection of image formats supported by the major
 * model providers (Anthropic, OpenAI, Gemini) plus `application/pdf`.
 * `image/*` is *not* used so we don't surface exotic subtypes like SVG/BMP
 * that some providers reject. Override `mediaTypes` to broaden this.
 */
export const DEFAULT_MEDIA_TYPES: string[] = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];

/**
 * Default cap (in bytes) on inline media results. Payloads larger than this
 * fall back to text-only output instead of being fully base64-encoded into
 * the model context (and persisted in storage on rehydration). Images must
 * also fit MAX_IMAGE_BASE64_BYTES once encoded, which this cap alone allows past.
 */
export const DEFAULT_MAX_MEDIA_BYTES = 10 * 1024 * 1024;

/** Bytes decoded from the start of a media file to check its signature. PDF allows its header anywhere in the first 1 KiB. */
export const MEDIA_SNIFF_BYTES = 1024;

const startsWithBytes = (bytes: Uint8Array, prefix: number[], offset = 0) =>
  bytes.length >= offset + prefix.length && prefix.every((byte, index) => bytes[offset + index] === byte);

/**
 * Media types with a fixed signature, and how to recognize each from a file's first bytes.
 * Other configured types (e.g. SVG, HEIC, audio) have no reliable signature here and are
 * trusted by extension.
 */
const MEDIA_SIGNATURES: [mediaType: string, matches: (bytes: Uint8Array) => boolean][] = [
  ['image/png', bytes => startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47])],
  ['image/jpeg', bytes => startsWithBytes(bytes, [0xff, 0xd8, 0xff])],
  // `GIF87a` or `GIF89a`.
  [
    'image/gif',
    bytes =>
      startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
      startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
  ],
  [
    'image/webp',
    bytes => startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWithBytes(bytes, [0x57, 0x45, 0x42, 0x50], 8),
  ],
  // A version header such as `%PDF-1.7`, which readers accept anywhere in the first 1 KiB.
  ['application/pdf', bytes => /%PDF-\d\.\d/.test(Buffer.from(bytes).toString('latin1'))],
];

const SIGNED_MEDIA_TYPES = new Set([...MEDIA_SIGNATURES.map(([mediaType]) => mediaType), 'image/jpg']);

/**
 * The media type to send for a file whose extension maps to `declared`. For types with a known
 * signature, this is the type the bytes show (so a PNG named `.jpg` goes as `image/png`), or
 * undefined when they show none: an HTML error page saved as `.pdf` is not a PDF, and providers
 * reject it with a 400 that also fails every later call carrying the same history.
 */
export function contentMediaType(bytes: Uint8Array, declared: string): string | undefined {
  if (!SIGNED_MEDIA_TYPES.has(declared.split(';', 1)[0]!.trim().toLowerCase())) return declared;
  // Only the first MEDIA_SNIFF_BYTES count, however many the caller read, so every tool agrees on a file.
  const head = bytes.subarray(0, MEDIA_SNIFF_BYTES);
  return MEDIA_SIGNATURES.find(([, matches]) => matches(head))?.[0];
}

/**
 * Longest image side, in pixels, that every provider accepts. Anthropic rejects a larger image with
 * a 400, and since the tool result is stored with the thread, every later call in it fails the same way.
 */
export const MAX_IMAGE_SIDE_PX = 8000;

/**
 * Largest image, once base64-encoded, that the Claude API accepts: 10 MB (Amazon Bedrock allows 5 MB).
 * Read as decimal megabytes, the smaller reading, so that no image the API refuses gets through.
 */
export const MAX_IMAGE_BASE64_BYTES = 10_000_000;

/** Largest image file that fits MAX_IMAGE_BASE64_BYTES once base64-encoded, which takes 4 bytes per 3. */
export const MAX_IMAGE_FILE_BYTES = (MAX_IMAGE_BASE64_BYTES / 4) * 3;

type ImageSize = { width: number; height: number };

/** JPEG start-of-frame markers, the segments that carry the image size. C4, C8 and CC are other tables. */
const isJpegStartOfFrame = (marker: number) =>
  marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

function jpegSize(bytes: Buffer): ImageSize | undefined {
  // Segments follow the 2-byte start-of-image marker; metadata such as EXIF can push the frame far in.
  let offset = 2;
  while (offset + 9 <= bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    const marker = bytes[offset + 1]!;
    // Any marker may be preceded by 0xFF fill bytes.
    if (marker === 0xff) {
      offset++;
      continue;
    }
    if (isJpegStartOfFrame(marker)) {
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    }
    offset += 2 + bytes.readUInt16BE(offset + 2);
  }
  return undefined;
}

function webpSize(bytes: Buffer): ImageSize | undefined {
  if (bytes.length < 30) return undefined;
  switch (bytes.toString('latin1', 12, 16)) {
    case 'VP8X':
      return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
    case 'VP8L': {
      const bits = bytes.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    case 'VP8 ':
      return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
    default:
      return undefined;
  }
}

/** How to read the size each image header declares, for the image types with a signature. */
const IMAGE_SIZE_READERS: Record<string, (bytes: Buffer) => ImageSize | undefined> = {
  // IHDR is the first chunk, except in Apple's CgBI variant, whose bytes there would read as a bogus size.
  'image/png': bytes =>
    bytes.length >= 24 && bytes.toString('latin1', 12, 16) === 'IHDR'
      ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
      : undefined,
  'image/gif': bytes =>
    bytes.length >= 10 ? { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) } : undefined,
  'image/webp': webpSize,
  'image/jpeg': jpegSize,
};

/** Why an image can't go to the model as a media part, and how to make a copy that can. */
export type OversizedImage = {
  /** What is too large, e.g. `9256x2562 px, larger than the 8000 px per side ...`. */
  note: string;
  /** What a copy must meet, e.g. `Downscale a copy so neither side exceeds 8000 px`. */
  fix: string;
};

/**
 * Why an image can't go to the model as a media part because of its size, or undefined when it can.
 * An image whose header can't be read is let through on its pixel size, as before this check existed.
 */
export function oversizedImage(bytes: Uint8Array, mediaType: string): OversizedImage | undefined {
  // Read the layout the bytes have: a screenshot's declared type is not checked against its content.
  const detected = contentMediaType(bytes, mediaType);
  const readSize = IMAGE_SIZE_READERS[detected ?? ''];
  const size = readSize?.(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  if (size && Math.max(size.width, size.height) > MAX_IMAGE_SIDE_PX) {
    return {
      note: `${size.width}x${size.height} px, larger than the ${MAX_IMAGE_SIDE_PX} px per side that providers such as Anthropic accept, so it was not sent as media`,
      fix: `Downscale a copy so neither side exceeds ${MAX_IMAGE_SIDE_PX} px`,
    };
  }
  if (!(detected ?? mediaType).toLowerCase().startsWith('image/')) return undefined;
  const base64Bytes = Math.ceil(bytes.byteLength / 3) * 4;
  if (base64Bytes > MAX_IMAGE_BASE64_BYTES) {
    return {
      note: `${base64Bytes} bytes once base64-encoded, more than the ${MAX_IMAGE_BASE64_BYTES} per image that providers such as Anthropic accept, so it was not sent as media`,
      fix: `Downscale or recompress a copy so the file is at most ${MAX_IMAGE_FILE_BYTES} bytes`,
    };
  }
  return undefined;
}

/** Whether a whole file is UTF-8 text: no NUL bytes and no invalid sequences. */
export function isUtf8Text(content: Uint8Array): boolean {
  if (content.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(content);
    return true;
  } catch {
    return false;
  }
}

/**
 * Shared `toModelOutput` handler for tools that may return a MediaToolResult.
 * Surfaces the media as a native part; returns undefined for plain string
 * output so we don't store a duplicate copy on providerMetadata.
 */
export function mediaToModelOutput(output: unknown) {
  if (isMediaToolResult(output)) {
    return {
      type: 'content' as const,
      value: [
        { type: 'text' as const, text: output.text },
        { type: 'media' as const, data: output.data, mediaType: output.mediaType },
      ],
    };
  }
  return undefined;
}
