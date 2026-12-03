// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { MainHeaderDescription } from '../MainHeader/main-header-description';
import { MainHeaderRoot } from '../MainHeader/main-header-root';
import { PageHeaderDescription } from '@/ds/new/layout/page-header/page-header-description';

/** Server-renders the element and parses it like a browser would, so invalid nesting gets moved out of its parent. */
function parse(element: ReactElement) {
  const doc = new DOMParser().parseFromString(renderToStaticMarkup(element), 'text/html');
  return doc.body;
}

describe('loading header descriptions', () => {
  it.each([
    ['MainHeader.Description', <MainHeaderDescription isLoading />],
    ['MainHeader with description="loading"', <MainHeaderRoot title="Agents" description="loading" />],
    ['PageHeader.Description', <PageHeaderDescription isLoading />],
  ])('%s keeps its skeleton inside the paragraph after parsing', (_, element) => {
    const body = parse(element);
    const paragraph = body.querySelector('p');
    expect(paragraph).not.toBeNull();
    // A block element inside <p> would be hoisted out by the parser, leaving the paragraph empty.
    expect(paragraph?.querySelector('[class*="bg-muted"]')).not.toBeNull();
    expect(body.querySelectorAll('p > div, p div')).toHaveLength(0);
  });
});
