import { describe, expect, it } from 'vitest';

import { MAX_IMAGE_SIDE_PX, MEDIA_SNIFF_BYTES, contentMediaType, oversizedImageNote } from './media';
import { IMAGE_HEADERS } from './test-utils/image-headers';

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
});
