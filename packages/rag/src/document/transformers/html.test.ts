import { describe, expect, it } from 'vitest';
import { MDocument } from '../document';

const chunkBoth = async (html: string) => ({
  headers: (await MDocument.fromHTML(html).chunk({ strategy: 'html', headers: [['h1', 'Header 1']] })).map(c => c.text),
  sections: (await MDocument.fromHTML(html).chunk({ strategy: 'html', sections: [['h1', 'Header 1']] })).map(
    c => c.text,
  ),
});

describe('HTML transformers text extraction', () => {
  it.each([
    ['<h1>Intro</h1><p>Hello <b>world</b></p><ul><li>One</li><li>Two</li></ul>', 'Hello world One Two'],
    ['<h1>Intro</h1><p>Plain paragraph</p>', 'Plain paragraph'],
    ['<h1>Intro</h1><div><div><p>x</p></div></div>', 'x'],
    ['<h1>Intro</h1><p>Hel<b>lo</b></p>', 'Hello'],
    ['<h1>Intro</h1><fieldset><legend>Name</legend>Bob</fieldset>', 'Name Bob'],
    [
      '<h1>Intro</h1><div><details><summary>First</summary></details><details><summary>Second</summary></details></div>',
      'First Second',
    ],
  ])('extracts each piece of text once: %s', async (html, expected) => {
    const { headers, sections } = await chunkBoth(html);
    expect(headers).toEqual([expected]);
    expect(sections).toEqual([expected]);
  });
});

const chunkWith = async (mode: 'headers' | 'sections', html: string, selectors: [string, string][]) =>
  (await MDocument.fromHTML(html).chunk({ strategy: 'html', [mode]: selectors })).map(({ text, metadata }) => {
    const { xpath: _xpath, ...rest } = metadata;
    return { text, metadata: rest };
  });

describe.each(['headers', 'sections'] as const)('HTML %s chunking in document order', mode => {
  const selectors: [string, string][] = [
    ['h1', 'title'],
    ['h2', 'section'],
  ];

  it.each([
    [
      'sibling headings',
      '<h1>Guide</h1><p>alpha</p><h2>Install</h2><p>bravo</p>',
      [
        { text: 'alpha', metadata: { title: 'Guide' } },
        { text: 'bravo', metadata: { section: 'Install' } },
      ],
    ],
    [
      'heading wrapped in <header>',
      '<article><header><h1>Guide</h1></header><p>alpha</p><h2>Install</h2><p>bravo</p></article>',
      [
        { text: 'alpha', metadata: { title: 'Guide' } },
        { text: 'bravo', metadata: { section: 'Install' } },
      ],
    ],
    [
      'heading and body in separate wrappers',
      '<div class="title"><h1>Guide</h1></div><div class="content"><p>alpha</p><p>bravo</p></div>',
      [{ text: 'alpha bravo', metadata: { title: 'Guide' } }],
    ],
    [
      'body in a sibling container',
      '<section><h2>Install</h2></section><section><p>alpha</p></section><h2>Usage</h2><p>bravo</p>',
      [
        { text: 'alpha', metadata: { section: 'Install' } },
        { text: 'bravo', metadata: { section: 'Usage' } },
      ],
    ],
    [
      'text before the first heading',
      '<p>alpha</p><h1>Guide</h1><p>bravo</p>',
      [
        { text: 'alpha', metadata: {} },
        { text: 'bravo', metadata: { title: 'Guide' } },
      ],
    ],
    [
      'nested next heading',
      '<h1>Guide</h1><p>alpha</p><div><h2>Install</h2><p>bravo</p></div><p>charlie</p>',
      [
        { text: 'alpha', metadata: { title: 'Guide' } },
        { text: 'bravo charlie', metadata: { section: 'Install' } },
      ],
    ],
    [
      'document head',
      '<html><head><title>Page</title></head><body><h1>Guide</h1><p>alpha</p></body></html>',
      [{ text: 'alpha', metadata: { title: 'Guide' } }],
    ],
  ])('keeps all body text: %s', async (_name, html, expected) => {
    expect(await chunkWith(mode, html, selectors)).toEqual(expected);
  });

  it('keeps the xpath of the heading', async () => {
    const [chunk] = await MDocument.fromHTML('<article><header><h1>Guide</h1></header><p>alpha</p></article>').chunk({
      strategy: 'html',
      [mode]: selectors,
    });
    expect(chunk?.metadata.xpath).toBe('/article[1]/header[1]/h1[1]');
  });
});

describe.each(['headers', 'sections'] as const)('HTML %s chunking with CSS selectors', mode => {
  const html = '<body><h2 class="s">One</h2><p>alpha</p><h2 class="s">Two</h2><p>bravo</p></body>';
  const expected = [
    { text: 'alpha', metadata: { section: 'One' } },
    { text: 'bravo', metadata: { section: 'Two' } },
  ];

  it.each(['h2', 'H2', 'h2.s', '[class=s]', 'body > h2'])('uses the configured key for %s', async selector => {
    expect(await chunkWith(mode, html, [[selector, 'section']])).toEqual(expected);
  });

  it('matches case-sensitive class selectors', async () => {
    const mixedCase = html.replaceAll('class="s"', 'class="Section"');
    expect(await chunkWith(mode, mixedCase, [['h2.Section', 'section']])).toEqual(expected);
  });

  it('only splits on elements matched by the selector', async () => {
    const mixed = '<h2 class="s">One</h2><p>alpha</p><h2>Other</h2><p>bravo</p><h2 class="s">Two</h2><p>charlie</p>';
    expect(await chunkWith(mode, mixed, [['h2.s', 'section']])).toEqual([
      { text: 'alpha Other bravo', metadata: { section: 'One' } },
      { text: 'charlie', metadata: { section: 'Two' } },
    ]);
  });

  it('starts sections for matches nested inside another match', async () => {
    const nested = '<section class="title"><h2>Install</h2><p>alpha</p></section><p>bravo</p>';
    const chunks = await chunkWith(mode, nested, [
      ['section.title', 'Group'],
      ['h2', 'Heading'],
    ]);
    expect(chunks.at(-1)).toEqual({ text: 'alpha bravo', metadata: { Heading: 'Install' } });
    expect(chunks.slice(0, -1).map(chunk => chunk.text)).toEqual(['']);
  });
});
