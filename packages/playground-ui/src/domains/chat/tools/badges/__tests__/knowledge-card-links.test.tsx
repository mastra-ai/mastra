// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { forwardRef } from 'react';
import type { AnchorHTMLAttributes } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { KnowledgeLinksProvider } from '../../../knowledge/knowledge-links';
import { Body } from '../knowledge-card-parts';

afterEach(cleanup);

const Anchor = forwardRef<HTMLAnchorElement, AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }>(
  (props, ref) => <a ref={ref} {...props} />,
);

const refIds = new Map([
  ['org:acme#Holder/a', 'page-a'],
  ['org:acme#Holder/a|b', 'page-a-pipe-b'],
]);

const renderBody = (markdown: string) =>
  render(
    <KnowledgeLinksProvider pageHref={id => `/k?page=${id}`} Link={Anchor}>
      <Body markdown={markdown} refIds={refIds} />
    </KnowledgeLinksProvider>,
  );

describe('Knowledge tool card body links', () => {
  it('opens the page named by the whole [[a|b]] text when the result resolves it', () => {
    renderBody('See [[org:acme#Holder/a|b]].');
    expect(screen.getByRole('link', { name: 'org:acme#Holder/a|b' }).getAttribute('href')).toBe(
      '/k?page=page-a-pipe-b',
    );
  });

  it('keeps an escaped \\| as part of the page it names, through markdown', () => {
    renderBody('See [[org:acme#Holder/a\\|b]].');
    expect(screen.getByRole('link', { name: 'org:acme#Holder/a|b' }).getAttribute('href')).toBe(
      '/k?page=page-a-pipe-b',
    );
  });

  it('opens page a under its label when no page answers to the whole text', () => {
    renderBody('See [[org:acme#Holder/a|the holder]].');
    expect(screen.getByRole('link', { name: 'the holder' }).getAttribute('href')).toBe('/k?page=page-a');
  });

  it('keeps an escaped \\| as part of the page it names even when no page answers to it', () => {
    renderBody('See [[org:acme#Holder/a\\|nope]].');
    expect(screen.queryAllByRole('link')).toEqual([]);
    expect(screen.getByText('org:acme#Holder/a|nope')).toBeTruthy();
  });

  it('keeps an escaped \\| beside an emoji in the same sentence', () => {
    renderBody('Ship it 🚀, see [[org:acme#Holder/a\\|nope]].');
    expect(screen.queryAllByRole('link')).toEqual([]);
    expect(screen.getByText('org:acme#Holder/a|nope')).toBeTruthy();
  });

  it('keeps an escaped \\| beside an HTML entity in the same sentence', () => {
    renderBody('Tom &amp; Jerry, see [[org:acme#Holder/a\\|nope]].');
    expect(screen.queryAllByRole('link')).toEqual([]);
    expect(screen.getByText('org:acme#Holder/a|nope')).toBeTruthy();
  });

  it('keeps an escaped \\| in a multiline blockquote', () => {
    renderBody('> First line.\n> See [[org:acme#Holder/a\\|nope]].');
    expect(screen.queryAllByRole('link')).toEqual([]);
    expect(screen.getByText('org:acme#Holder/a|nope')).toBeTruthy();
  });

  it('keeps an escaped \\| after an earlier escaped backslash before a pipe', () => {
    renderBody('Use \\\\| in shells, see [[org:acme#Holder/a\\|nope]].');
    expect(screen.queryAllByRole('link')).toEqual([]);
    expect(screen.getByText('org:acme#Holder/a|nope')).toBeTruthy();
  });

  it('binds an escaped \\| to its own link, not an earlier entity-encoded lookalike', () => {
    const { container } = renderBody('&#91;&#91;org:acme#Holder/a|nope]] then [[org:acme#Holder/a\\|nope]]');
    expect(screen.getAllByRole('link').map(l => [l.textContent, l.getAttribute('href')])).toEqual([
      ['nope', '/k?page=page-a'],
    ]);
    expect(container.textContent).toContain('nope then org:acme#Holder/a|nope');
  });

  it('keeps an escaped \\| when an HTML entity sits inside the same target', () => {
    renderBody('See [[org:acme#Holder/a&amp;\\|nope]].');
    expect(screen.queryAllByRole('link')).toEqual([]);
    expect(screen.getByText('org:acme#Holder/a&|nope')).toBeTruthy();
  });

  const ownDelimiters = [
    ['decimal opening entities', 'See &#91;&#91;org:acme#Holder/a\\|nope]]'],
    ['hex opening entities', 'See &#x5B;&#x5b;org:acme#Holder/a\\|nope]]'],
    ['uppercase-X hex opening entities', 'See &#X5B;&#X5B;org:acme#Holder/a\\|nope]]'],
    ['named opening entities', 'See &lbrack;&lbrack;org:acme#Holder/a\\|nope]]'],
    ['backslash-escaped opening brackets', 'See \\[\\[org:acme#Holder/a\\|nope]]'],
    ['mixed opening delimiters', 'See &#91;[org:acme#Holder/a\\|nope]]'],
    ['decimal closing entities', 'See [[org:acme#Holder/a\\|nope&#93;&#93;'],
    ['hex closing entities', 'See [[org:acme#Holder/a\\|nope&#x5D;&#x5D;'],
    ['backslash-escaped closing brackets', 'See [[org:acme#Holder/a\\|nope\\]\\]'],
  ];

  it.each(ownDelimiters)('keeps an escaped \\| when the link itself is written with %s', (_name, markdown) => {
    renderBody(markdown);
    expect(screen.queryAllByRole('link')).toEqual([]);
    expect(screen.getByText('org:acme#Holder/a|nope')).toBeTruthy();
  });
});
