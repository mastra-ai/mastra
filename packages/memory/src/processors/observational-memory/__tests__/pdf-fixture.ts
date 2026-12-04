import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';

/**
 * Builds a structurally valid PDF with `pages` pages, padded to about `sizeBytes` with an
 * incompressible image stream on page 1 (like a vector drawing or scan). With
 * `objectStreams`, the catalog, page tree and pages live inside a FlateDecode object stream,
 * as PDF 1.5+ writers emit them, so `/Type /Page` never appears in the plain bytes.
 */
export function buildPdf({
  pages,
  sizeBytes,
  objectStreams = false,
}: {
  pages: number;
  sizeBytes: number;
  objectStreams?: boolean;
}): Buffer {
  const pageIds = Array.from({ length: pages }, (_, i) => 4 + i);
  const kids = pageIds.map(id => `${id} 0 R`).join(' ');
  const structural = [
    `<< /Type /Catalog /Pages 2 0 R >>`,
    `<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`,
    ...pageIds.map(
      (_, i) =>
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]${i === 0 ? ' /Resources << /XObject << /Im0 3 0 R >> >>' : ''} >>`,
    ),
  ];
  const padding = randomBytes(Math.max(0, sizeBytes - 2_000 - pages * 120));
  const chunks: Buffer[] = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const imageObject = Buffer.concat([
    Buffer.from(`3 0 obj\n<< /Type /XObject /Subtype /Image /Length ${padding.length} >>\nstream\n`, 'latin1'),
    padding,
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
  ]);

  if (objectStreams) {
    const ids = [1, 2, ...pageIds];
    let offset = 0;
    const header: string[] = [];
    const body: string[] = [];
    structural.forEach((object, i) => {
      header.push(`${ids[i]} ${offset}`);
      body.push(object);
      offset += object.length + 1;
    });
    const headerText = `${header.join(' ')} `;
    const compressed = deflateSync(Buffer.from(headerText + body.join('\n'), 'latin1'));
    chunks.push(
      Buffer.from(
        `${4 + pages} 0 obj\n<< /Type /ObjStm /N ${ids.length} /First ${headerText.length} /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
        'latin1',
      ),
      compressed,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    );
  } else {
    chunks.push(
      ...structural.map((object, i) =>
        Buffer.from(`${i < 2 ? i + 1 : pageIds[i - 2]} 0 obj\n${object}\nendobj\n`, 'latin1'),
      ),
    );
  }

  chunks.push(imageObject, Buffer.from('trailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'));
  return Buffer.concat(chunks);
}
