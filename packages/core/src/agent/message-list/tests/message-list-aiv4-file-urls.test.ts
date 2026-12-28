import { describe, expect, it } from 'vitest';
import { MessageList } from '../index';
import { convertMessages } from '../utils/convert-messages';

// Issue #33148: AI SDK v4 conversion must preserve any absolute file URL (as v5 does)
// and must send each file to the model exactly once.

const userMessageWithFile = (url: string, mediaType = 'image/png') => ({
  id: 'msg-1',
  role: 'user' as const,
  parts: [
    { type: 'text' as const, text: 'Describe this file' },
    { type: 'file' as const, url, mediaType },
  ],
});

const fileLikeParts = (content: unknown) =>
  (Array.isArray(content) ? content : []).filter((p: any) => p.type === 'file' || p.type === 'image');

const partUrl = (part: any) => String(part.type === 'image' ? part.image : part.data);

describe('MessageList AI SDK v4 conversion of file URLs (#33148)', () => {
  describe.each([
    ['gs://private-bucket/photo.png', 'image/png'],
    ['s3://private-bucket/report.pdf', 'application/pdf'],
    ['app-file:photo-123', 'image/png'],
  ])('%s', (url, mediaType) => {
    it('preserves the URL in get.all.core()', () => {
      const list = new MessageList().add(userMessageWithFile(url, mediaType), 'input');
      const core = list.get.all.core();
      expect(core).toHaveLength(1);
      const files = fileLikeParts(core[0]!.content);
      expect(files).toHaveLength(1);
      expect(partUrl(files[0])).toBe(url);
      expect(files[0].mimeType).toBe(mediaType);
    });

    it('preserves the URL in convertMessages(...).to("AIV4.Core")', () => {
      const core = convertMessages([userMessageWithFile(url, mediaType)]).to('AIV4.Core');
      const files = fileLikeParts(core[0]!.content);
      expect(files).toHaveLength(1);
      expect(partUrl(files[0])).toBe(url);
    });

    it('serializes for spans without throwing', () => {
      const list = new MessageList().add(userMessageWithFile(url, mediaType), 'input');
      expect(JSON.stringify(list.serializeForSpan())).toContain(url);
    });
  });

  it('emits an https file once, not once per stored representation', () => {
    const url = 'https://example.com/photo.png';
    const list = new MessageList().add(userMessageWithFile(url), 'input');

    // The stored message carries the file in both parts and experimental_attachments.
    const [stored] = list.get.all.db();
    expect(stored!.content.parts.filter(p => p.type === 'file')).toHaveLength(1);
    expect(stored!.content.experimental_attachments).toHaveLength(1);

    const [ui] = list.get.all.aiV4.ui();
    expect(ui!.experimental_attachments).toHaveLength(1);

    const files = fileLikeParts(list.get.all.core()[0]!.content);
    expect(files).toHaveLength(1);
    expect(partUrl(files[0])).toBe(url);

    expect(fileLikeParts(convertMessages([userMessageWithFile(url)]).to('AIV4.Core')[0]!.content)).toHaveLength(1);
  });

  it('keeps the file part MIME type when the stored attachment has none', () => {
    const url = 's3://private-bucket/photo.png';
    const list = new MessageList().add(
      {
        id: 'msg-1',
        role: 'user',
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [
            { type: 'text', text: 'Describe this file' },
            { type: 'file', data: url, mimeType: 'image/png' },
          ],
          experimental_attachments: [{ url }],
        },
      },
      'memory',
    );

    const [ui] = list.get.all.aiV4.ui();
    expect(ui!.experimental_attachments).toEqual([{ url, contentType: 'image/png' }]);

    const files = fileLikeParts(list.get.all.core()[0]!.content);
    expect(files).toHaveLength(1);
    expect(files[0].mimeType).toBe('image/png');
  });

  it('keeps a file that is intentionally sent twice in parts', () => {
    const url = 'https://example.com/photo.png';
    const list = new MessageList().add(
      {
        id: 'msg-1',
        role: 'user',
        parts: [
          { type: 'text', text: 'Compare these' },
          { type: 'file', url, mediaType: 'image/png' },
          { type: 'file', url, mediaType: 'image/png' },
        ],
      },
      'input',
    );
    expect(fileLikeParts(list.get.all.core()[0]!.content)).toHaveLength(2);
  });
});
