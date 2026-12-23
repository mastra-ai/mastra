import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { appendRevision, buildPdf } from './__tests__/pdf-fixture';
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

  it('counts the current page tree after pages are deleted in an incremental update', () => {
    const thirty = buildPdf({ pages: 30, sizeBytes: 50_000 });
    const onePage = appendRevision(thirty, { 2: '<< /Type /Pages /Kids [4 0 R] /Count 1 >>' });

    expect(countPdfPages(thirty)).toBe(30);
    expect(countPdfPages(onePage)).toBe(1);
  });

  it('follows a catalog that an incremental update points at a new page tree', () => {
    const thirty = buildPdf({ pages: 30, sizeBytes: 50_000 });
    const twoPages = appendRevision(thirty, {
      1: '<< /Type /Catalog /Pages 90 0 R >>',
      90: '<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>',
    });

    expect(countPdfPages(twoPages)).toBe(2);
  });

  it('counts the current page tree when the update keeps it in an object stream', () => {
    const thirty = buildPdf({ pages: 30, sizeBytes: 50_000, objectStreams: true });
    const objects = '<< /Type /Pages /Kids [4 0 R] /Count 1 >>';
    const header = '2 0 ';
    const data = deflateSync(Buffer.from(header + objects, 'latin1'));
    const onePage = Buffer.concat([
      thirty,
      Buffer.from(
        `80 0 obj\n<< /Type /ObjStm /N 1 /First ${header.length} /Filter /FlateDecode /Length ${data.length} >>\nstream\n`,
        'latin1',
      ),
      data,
      Buffer.from(
        '\nendstream\nendobj\n81 0 obj\n<< /Type /XRef /Root 1 0 R /Size 82 >>\nstream\n\nendstream\nendobj\nstartxref\n0\n%%EOF\n',
        'latin1',
      ),
    ]);

    expect(countPdfPages(thirty)).toBe(30);
    expect(countPdfPages(onePage)).toBe(1);
  });

  it.each([
    ['corrupt data', '/Filter /FlateDecode', Buffer.from('not deflate data', 'latin1')],
    ['predictor parameters', '/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 4 >>', undefined],
    ['an unsupported filter', '/Filter /LZWDecode', Buffer.from('lzw bytes', 'latin1')],
  ])('returns undefined when the update keeps the page tree in an object stream with %s', (_, filter, raw) => {
    const thirty = buildPdf({ pages: 30, sizeBytes: 50_000, objectStreams: true });
    const header = '2 0 ';
    const data = raw ?? deflateSync(Buffer.from(`${header}<< /Type /Pages /Kids [4 0 R] /Count 1 >>`, 'latin1'));
    const unreadable = Buffer.concat([
      thirty,
      Buffer.from(
        `80 0 obj\n<< /Type /ObjStm /N 1 /First ${header.length} ${filter} /Length ${data.length} >>\nstream\n`,
        'latin1',
      ),
      data,
      Buffer.from(
        '\nendstream\nendobj\n81 0 obj\n<< /Type /XRef /Root 1 0 R /Size 82 >>\nstream\n\nendstream\nendobj\nstartxref\n0\n%%EOF\n',
        'latin1',
      ),
    ]);

    expect(countPdfPages(unreadable)).toBeUndefined();
  });

  it('returns undefined when an updated PDF has no page tree it can resolve', () => {
    const thirty = buildPdf({ pages: 30, sizeBytes: 50_000 });
    const unresolved = appendRevision(thirty, { 2: '<< /Type /Pages /Kids [4 0 R] /Count 1 >>' }, '70 0 R');

    expect(countPdfPages(unresolved)).toBeUndefined();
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
