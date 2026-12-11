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
});
