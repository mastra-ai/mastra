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

  chunks.push(imageObject, Buffer.from('trailer\n<< /Root 1 0 R >>\nstartxref\n0\n%%EOF\n', 'latin1'));
  return Buffer.concat(chunks);
}

/**
 * Appends an incremental update, as a PDF editor does when it saves changes: the new versions
 * of `objects` (object number to dictionary), a cross-reference section for them and a
 * trailer that points back at the previous revision. Earlier revisions stay in the bytes.
 */
export function appendRevision(pdf: Buffer, objects: Record<number, string>, root = '1 0 R'): Buffer {
  const text = pdf.toString('latin1');
  const previousXref = text.lastIndexOf('startxref');
  const prev = previousXref === -1 ? undefined : Number(/startxref\s+(\d+)/.exec(text.slice(previousXref))?.[1]);
  const chunks: Buffer[] = [pdf];
  let offset = pdf.length;
  const entries: string[] = [];
  for (const [id, dict] of Object.entries(objects)) {
    const body = Buffer.from(`${id} 0 obj\n${dict}\nendobj\n`, 'latin1');
    entries.push(`${id} 1\n${String(offset).padStart(10, '0')} 00000 n \n`);
    chunks.push(body);
    offset += body.length;
  }
  const previousSize = [...text.matchAll(/\/Size\s+(\d+)/g)].at(-1);
  const size = Math.max(Number(previousSize?.[1] ?? 0), ...Object.keys(objects).map(id => Number(id) + 1));
  const prevEntry = prev === undefined ? '' : ` /Prev ${prev}`;
  chunks.push(
    Buffer.from(
      `xref\n${entries.join('')}trailer\n<< /Size ${size} /Root ${root}${prevEntry} >>\nstartxref\n${offset}\n%%EOF\n`,
      'latin1',
    ),
  );
  return Buffer.concat(chunks);
}
