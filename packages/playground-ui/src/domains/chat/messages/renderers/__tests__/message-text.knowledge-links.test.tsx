// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { forwardRef } from 'react';
import type { AnchorHTMLAttributes } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { KnowledgeLinksProvider } from '../../../knowledge/knowledge-links';
import { MessageText } from '../message-text';

afterEach(cleanup);

const Anchor = forwardRef<HTMLAnchorElement, AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }>(
  (props, ref) => <a ref={ref} {...props} />,
);

const known = new Set(['docs:mastra#guides/memory', 'org:acme#Holder/a', 'org:acme#Holder/a|b']);

const renderText = (text: string, linked = true) => {
  const node = <MessageText text={text} metadata={undefined} />;
  return render(
    linked ? (
      <KnowledgeLinksProvider
        pageHref={id => `/k?page=${id}`}
        refHref={ref => `/k?page=${encodeURIComponent(ref)}`}
        Link={Anchor}
        usePagePreview={({ pageRef }) =>
          pageRef && known.has(pageRef) ? { name: 'Memory', kind: 'Page', pageRef } : undefined
        }
      >
        {node}
      </KnowledgeLinksProvider>
    ) : (
      node
    ),
  );
};

describe('MessageText Knowledge references', () => {
  it('links [[ref]] to the page', () => {
    renderText('See [[org:acme#policies/refunds]] for details.');
    expect(screen.getByRole('link', { name: 'org:acme#policies/refunds' }).getAttribute('href')).toBe(
      '/k?page=org%3Aacme%23policies%2Frefunds',
    );
  });

  it('links a bare scope address and leaves the sentence full stop out of it', () => {
    renderText('Read docs:mastra#guides/memory.');
    const link = screen.getByRole('link', { name: 'docs:mastra#guides/memory' });
    expect(link.getAttribute('href')).toBe('/k?page=docs%3Amastra%23guides%2Fmemory');
  });

  it('does not turn URLs or inline code into page links', () => {
    renderText('Go to https://example.com/a#b or `docs:mastra#guides/memory`.');
    expect(screen.queryAllByRole('link').map(a => a.getAttribute('href'))).toEqual(['https://example.com/a#b']);
  });

  it('leaves references as plain text when the host has no Knowledge pages', () => {
    renderText('See [[org:acme#policies/refunds]] and docs:mastra#guides/memory.', false);
    expect(screen.queryAllByRole('link')).toEqual([]);
  });

  it('shows a reference as written when the host opens pages by id only', () => {
    const { container } = render(
      <KnowledgeLinksProvider pageHref={id => `/k/${id}`} Link={Anchor}>
        <MessageText text="See [[org:acme#policies/refunds]] now." metadata={undefined} />
      </KnowledgeLinksProvider>,
    );
    expect(screen.queryAllByRole('link')).toEqual([]);
    expect(container.textContent).toBe('See [[org:acme#policies/refunds]] now.');
  });

  it('leaves text that only looks like an address as text unless the page resolves', () => {
    renderText('Try localhost:3000#top, git:abc#1, c:1#2, mailto:x#y or note:2024-01-01#todo.');
    expect(screen.queryAllByRole('link')).toEqual([]);
  });

  it('links a [[ref]] without checking it resolves', () => {
    renderText('See [[localhost:3000#top]].');
    expect(screen.getAllByRole('link')).toHaveLength(1);
  });

  it('opens page a labeled b from [[a|b]], even when a page answers to the whole text', () => {
    renderText('See [[org:acme#Holder/a|b]].');
    const link = screen.getByRole('link', { name: 'b' });
    expect(link.getAttribute('href')).toBe('/k?page=org%3Aacme%23Holder%2Fa');
  });

  it('keeps an escaped \\| as part of the page it names, through markdown', () => {
    renderText('See [[org:acme#Holder/a\\|b]].');
    const link = screen.getByRole('link', { name: 'org:acme#Holder/a|b' });
    expect(link.getAttribute('href')).toBe('/k?page=org%3Aacme%23Holder%2Fa%7Cb');
  });

  it('opens page a under label b from an unescaped |', () => {
    renderText('See [[org:acme#Holder/a|the holder]] and keep a\\|b in prose.');
    const link = screen.getByRole('link', { name: 'the holder' });
    expect(link.getAttribute('href')).toBe('/k?page=org%3Aacme%23Holder%2Fa');
    expect(screen.getByText(/keep a\|b in prose/)).toBeTruthy();
  });

  it('keeps an escaped \\| as part of the page it names even when no page answers to it', () => {
    renderText('See [[org:acme#Holder/a\\|nope]].');
    const link = screen.getByRole('link', { name: 'org:acme#Holder/a|nope' });
    expect(link.getAttribute('href')).toBe('/k?page=org%3Aacme%23Holder%2Fa%7Cnope');
  });

  it('keeps an escaped \\| beside an emoji in the same sentence', () => {
    renderText('Ship it 🚀, see [[org:acme#Holder/a\\|nope]].');
    const link = screen.getByRole('link', { name: 'org:acme#Holder/a|nope' });
    expect(link.getAttribute('href')).toBe('/k?page=org%3Aacme%23Holder%2Fa%7Cnope');
  });

  it('keeps an escaped \\| beside an HTML entity in the same sentence', () => {
    renderText('Tom &amp; Jerry, see [[org:acme#Holder/a\\|nope]].');
    const link = screen.getByRole('link', { name: 'org:acme#Holder/a|nope' });
    expect(link.getAttribute('href')).toBe('/k?page=org%3Aacme%23Holder%2Fa%7Cnope');
  });

  it('keeps an escaped \\| in a multiline blockquote', () => {
    renderText('> First line.\n> See [[org:acme#Holder/a\\|nope]].');
    const link = screen.getByRole('link', { name: 'org:acme#Holder/a|nope' });
    expect(link.getAttribute('href')).toBe('/k?page=org%3Aacme%23Holder%2Fa%7Cnope');
  });

  it('keeps an escaped \\| after an earlier escaped backslash before a pipe', () => {
    renderText('Use \\\\| in shells, see [[org:acme#Holder/a\\|nope]].');
    const link = screen.getByRole('link', { name: 'org:acme#Holder/a|nope' });
    expect(link.getAttribute('href')).toBe('/k?page=org%3Aacme%23Holder%2Fa%7Cnope');
  });

  it('binds an escaped \\| to its own link, not an earlier entity-encoded lookalike', () => {
    renderText('&#91;&#91;org:acme#Holder/a|nope]] then [[org:acme#Holder/a\\|nope]]');
    expect(screen.getAllByRole('link').map(l => [l.textContent, l.getAttribute('href')])).toEqual([
      ['nope', '/k?page=org%3Aacme%23Holder%2Fa'],
      ['org:acme#Holder/a|nope', '/k?page=org%3Aacme%23Holder%2Fa%7Cnope'],
    ]);
  });

  it('keeps an escaped \\| when an HTML entity sits inside the same target', () => {
    renderText('See [[org:acme#Holder/a&amp;\\|nope]].');
    const link = screen.getByRole('link', { name: 'org:acme#Holder/a&|nope' });
    expect(link.getAttribute('href')).toBe('/k?page=org%3Aacme%23Holder%2Fa%26%7Cnope');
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
    renderText(markdown);
    expect(screen.getAllByRole('link').map(link => [link.textContent, link.getAttribute('href')])).toEqual([
      ['org:acme#Holder/a|nope', '/k?page=org%3Aacme%23Holder%2Fa%7Cnope'],
    ]);
  });
});
