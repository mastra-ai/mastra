const u16le = (value: number) => Buffer.from([value & 0xff, value >> 8]);
const u16be = (value: number) => Buffer.from([value >> 8, value & 0xff]);
const u24le = (value: number) => Buffer.from([value & 0xff, (value >> 8) & 0xff, value >> 16]);
const riffWebp = (chunk: string, body: Buffer) =>
  Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.from(chunk), Buffer.alloc(4), body]);

/** The start of a PNG declaring `width` x `height`: its signature and IHDR chunk. */
export function pngHeader(width: number, height: number): Buffer {
  const size = Buffer.alloc(8);
  size.writeUInt32BE(width, 0);
  size.writeUInt32BE(height, 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
    Buffer.from('IHDR'),
    size,
  ]);
}

/**
 * The start of a progressive JPEG declaring `width` x `height`: an APP0 segment and a 0xFF fill byte
 * sit between the start of the file and the frame header. With `exifBytes`, an APP1 EXIF segment that
 * long comes first, as phones and cameras write it, and pushes the frame header that far in.
 */
export function jpegHeader(width: number, height: number, { exifBytes = 0 } = {}): Buffer {
  const exif = exifBytes
    ? [Buffer.from([0xff, 0xe1]), u16be(2 + exifBytes), Buffer.from('Exif\0\0'), Buffer.alloc(exifBytes - 6)]
    : [];
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...exif,
    Buffer.from([0xff, 0xe0]),
    u16be(16),
    Buffer.from('JFIF\0'),
    Buffer.alloc(9),
    Buffer.from([0xff, 0xff, 0xc2]),
    u16be(17),
    Buffer.from([8]),
    u16be(height),
    u16be(width),
    Buffer.alloc(10),
  ]);
}

/** The smallest header each format needs to declare its size, laid out as encoders write it. */
export const IMAGE_HEADERS: [format: string, mediaType: string, header: (width: number, height: number) => Buffer][] = [
  ['PNG', 'image/png', pngHeader],
  ['progressive JPEG', 'image/jpeg', jpegHeader],
  ['JPEG with 4 KiB of EXIF', 'image/jpeg', (width, height) => jpegHeader(width, height, { exifBytes: 4096 })],
  ['GIF', 'image/gif', (width, height) => Buffer.concat([Buffer.from('GIF89a'), u16le(width), u16le(height)])],
  [
    'extended WebP',
    'image/webp',
    (width, height) => riffWebp('VP8X', Buffer.concat([Buffer.alloc(4), u24le(width - 1), u24le(height - 1)])),
  ],
  [
    'lossless WebP',
    'image/webp',
    (width, height) => {
      const bits = Buffer.alloc(4);
      bits.writeUInt32LE(((width - 1) | ((height - 1) << 14)) >>> 0, 0);
      return riffWebp('VP8L', Buffer.concat([Buffer.from([0x2f]), bits, Buffer.alloc(5)]));
    },
  ],
  [
    'lossy WebP',
    'image/webp',
    (width, height) =>
      riffWebp('VP8 ', Buffer.concat([Buffer.alloc(3), Buffer.from([0x9d, 0x01, 0x2a]), u16le(width), u16le(height)])),
  ],
];
