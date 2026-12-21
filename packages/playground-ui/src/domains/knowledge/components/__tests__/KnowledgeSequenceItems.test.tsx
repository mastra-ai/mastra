// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { knowledgePageRefIndex } from '../../lib/pageRefs';
import { KnowledgeSequenceItems } from '../KnowledgeSequenceItems';
import { sequenceItem } from './fixtures/sequence-item';

function renderItem(body: string, title: string | null = null, { withLinks = true } = {}) {
  return render(
    <KnowledgeSequenceItems.Root>
      <KnowledgeSequenceItems.List
        items={[sequenceItem(body, title)]}
        info={{ orderBy: 'timeline', itemSchema: null }}
        links={withLinks ? { index: knowledgePageRefIndex([]), onPageClick: () => {} } : undefined}
      />
    </KnowledgeSequenceItems.Root>,
  );
}

describe('KnowledgeSequenceItems', () => {
  describe('when item text contains indented code', () => {
    it('preserves the code without inserting hard-break escapes', () => {
      const { container } = renderItem('    npm i\n    npm test');
      expect(container.querySelector('pre')?.textContent).toBe('npm i\nnpm test');
    });
  });
  describe('when a fenced code line resembles a closing fence', () => {
    it('keeps the line and the following code inside the fence unchanged', () => {
      const { container } = renderItem('```txt\n``` not a closing fence\nfirst\nsecond\n```');
      expect(container.querySelector('pre')?.textContent).toBe('``` not a closing fence\nfirst\nsecond');
    });
  });
  describe('when item text contains a Setext heading', () => {
    it('keeps the heading text without a literal escape', () => {
      renderItem('Heading\n=======\n\nBody');
      expect(screen.getByRole('heading', { name: 'Heading' }).textContent).toBe('Heading');
    });
  });
  describe('when the title and body mention different people', () => {
    it('keeps the distinct title', () => {
      const { container } = renderItem('Asked [[bob]] to deploy', 'Asked @alice to deploy');
      expect(container.querySelector('strong')?.textContent).toBe('Asked @alice to deploy');
    });
  });
  describe('when the title and body link pages with the same last segment in different places', () => {
    it('keeps the title', () => {
      const { container } = renderItem('See [[docs:b#deploy]]', 'See [[docs:a#deploy]]');
      expect(container.querySelector('strong')?.textContent).toBe('See [[docs:a#deploy]]');
    });
  });
  describe('when the title and body link the same page', () => {
    it('hides the repeated title', () => {
      const { container } = renderItem('See [[docs:a#deploy]]', 'See [[docs:a#deploy]]');
      expect(container.querySelector('strong')).toBeNull();
    });
  });
  describe('when the host gives no page-link navigation', () => {
    it('still renders the item text as Markdown', () => {
      const { container } = renderItem('**Deploy** done', null, { withLinks: false });
      expect(container.querySelector('strong')?.textContent).toBe('Deploy');
      expect(container.textContent).not.toContain('**');
    });
  });
});
