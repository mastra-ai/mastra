// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { knowledgePageRefIndex } from '../../lib/pageRefs';
import { KnowledgeSequenceItems } from '../KnowledgeSequenceItems';
import { sequenceItem } from './fixtures/sequence-item';

function renderItem(body: string, title: string | null = null) {
  return render(
    <KnowledgeSequenceItems.Root>
      <KnowledgeSequenceItems.List
        items={[sequenceItem(body, title)]}
        info={{ orderBy: 'timeline', itemSchema: null }}
        links={{ index: knowledgePageRefIndex([]), onPageClick: () => {} }}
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
});
