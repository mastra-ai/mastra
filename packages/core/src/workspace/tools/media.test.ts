import { describe, expect, it } from 'vitest';

import { MAX_IMAGE_SIDE_PX, MEDIA_SNIFF_BYTES, contentMediaType, oversizedImageNote } from './media';
import { IMAGE_HEADERS, jpegHeader, pngHeader } from './test-utils/image-headers';

/** `pad` bytes of text followed by a PDF version header, as a PDF with leading junk is stored. */
function pdfWithHeaderAt(pad: number) {
  return Buffer.concat([Buffer.alloc(pad, 0x20), Buffer.from('%PDF-1.4\n')]);
}

// read_file and skill_read read different amounts of a file before sniffing it. The same file
// must get the same answer from both, so the window is fixed at MEDIA_SNIFF_BYTES.
describe('contentMediaType sniff window', () => {
  it('recognizes a PDF whose header ends on the last byte of the window', () => {
    expect(contentMediaType(pdfWithHeaderAt(MEDIA_SNIFF_BYTES - '%PDF-1.4'.length), 'application/pdf')).toBe(
      'application/pdf',
    );
  });

  it('ignores a PDF header that straddles the end of the window, however much the caller read', () => {
    expect(contentMediaType(pdfWithHeaderAt(MEDIA_SNIFF_BYTES - 6), 'application/pdf')).toBeUndefined();
  });
});

// Anthropic rejects an image past 8000 px on a side, and the stored result then fails every later call in the thread.
describe('oversizedImageNote', () => {
  it.each(IMAGE_HEADERS)('refuses a %s over the limit on either side and accepts one at it', (_, mediaType, header) => {
    expect(oversizedImageNote(header(2562, 9256), mediaType)).toMatch(/^2562x9256 px, larger than the 8000 px/);
    expect(oversizedImageNote(header(9256, 2562), mediaType)).toMatch(/^9256x2562 px/);
    expect(oversizedImageNote(header(MAX_IMAGE_SIDE_PX, MAX_IMAGE_SIDE_PX), mediaType)).toBeUndefined();
  });

  // A screenshot's declared type is never checked against its bytes. Read as a PNG, a JPEG's header
  // gives a height in the billions, which refused an ordinary screenshot.
  it('reads an image labeled with the wrong type by what its bytes are', () => {
    expect(oversizedImageNote(jpegHeader(9256, 2562), 'image/png')).toMatch(/^9256x2562 px/);
    expect(oversizedImageNote(jpegHeader(1280, 800), 'image/png')).toBeUndefined();
  });

  // An image whose size can't be read still goes as media, as it did before this check.
  it("lets through a PNG whose first chunk isn't IHDR, as in Apple's CgBI variant", () => {
    const png = pngHeader(1280, 800);
    const cgbiChunk = Buffer.from([0, 0, 0, 4, ...Buffer.from('CgBI'), 0x50, 0, 0x20, 0x02, 0xff, 0xff, 0xff, 0xff]);
    expect(
      oversizedImageNote(Buffer.concat([png.subarray(0, 8), cgbiChunk, png.subarray(8)]), 'image/png'),
    ).toBeUndefined();
  });
});
