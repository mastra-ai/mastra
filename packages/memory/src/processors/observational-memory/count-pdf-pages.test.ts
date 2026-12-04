import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { countPdfPages } from './count-pdf-pages';

const pdf = (body: string) => Buffer.from(`%PDF-1.7\n${body}\n%%EOF\n`, 'latin1');

describe('countPdfPages', () => {
  it('returns undefined for bytes that are not a PDF', () => {
    expect(countPdfPages(Buffer.from('not a pdf /Type /Pages /Count 3'))).toBeUndefined();
  });

  it('reads the root page tree count', () => {
    const body = [
      '1 0 obj << /Type /Pages /Kids [2 0 R 3 0 R] /Count 12 >> endobj',
      '2 0 obj << /Type /Pages /Parent 1 0 R /Kids [] /Count 7 >> endobj',
      '3 0 obj << /Type /Pages /Parent 1 0 R /Kids [] /Count 5 >> endobj',
    ].join('\n');

    expect(countPdfPages(pdf(body))).toBe(12);
  });

  it('ignores outline counts outside the page tree', () => {
    const body = [
      '1 0 obj << /Type /Outlines /Count 400 >> endobj',
      '2 0 obj << /Count 3 /Kids [] /Type /Pages >> endobj',
    ].join('\n');

    expect(countPdfPages(pdf(body))).toBe(3);
  });

  it('counts leaf pages when the page tree has no count', () => {
    const body = Array.from({ length: 4 }, (_, i) => `${i + 1} 0 obj << /Type /Page /Parent 9 0 R >> endobj`).join(
      '\n',
    );

    expect(countPdfPages(pdf(body))).toBe(4);
  });

  it('reads the page tree from a FlateDecode object stream', () => {
    const objects = '<< /Type /Pages /Kids [] /Count 9 >>';
    const data = deflateSync(Buffer.from(objects, 'latin1'));
    const buffer = Buffer.concat([
      Buffer.from(
        `%PDF-1.7\n5 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${data.length} >>\nstream\n`,
      ),
      data,
      Buffer.from('\nendstream\nendobj\n%%EOF\n'),
    ]);

    expect(countPdfPages(buffer)).toBe(9);
  });

  it('returns undefined when no page tree or page can be found', () => {
    expect(countPdfPages(pdf('1 0 obj << /Type /Catalog >> endobj'))).toBeUndefined();
  });

  it('stays fast on hostile input full of page-tree and object-stream markers', () => {
    const pages = pdf('<< /Type /Pages /Count 3 '.repeat(250_000));
    const streams = pdf('<< /Type /ObjStm /Filter /FlateDecode >>stream\nxx'.repeat(120_000));

    const started = performance.now();
    countPdfPages(pages);
    countPdfPages(streams);

    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
