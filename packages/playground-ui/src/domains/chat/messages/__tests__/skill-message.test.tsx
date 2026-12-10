// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { SkillMessage } from '../skill-message';
import { SignalActivity } from '@/ds/components/ai/activity';

afterEach(() => cleanup());

const activation = { name: 'factory-review', instructions: 'Review the pull request.' };

function textSizeOf(element: HTMLElement) {
  return [...element.classList].filter(name => /^text-(subheading|body|caption|meta)/.test(name));
}

describe('SkillMessage', () => {
  describe('when drawn inline in a transcript', () => {
    it('reads at the same size as the signal lines around it', () => {
      render(
        <>
          <SignalActivity kind="reactive" label="factory-work-item" message="snapshot" appearance="inline" />
          <SkillMessage activation={activation} appearance="inline" />
        </>,
      );

      const skillLabel = screen.getByText('Skill');
      const signalLabel = screen.getByText('Factory work item');

      expect(textSizeOf(skillLabel)).toEqual(['text-subheading']);
      expect(textSizeOf(skillLabel)).toEqual(textSizeOf(signalLabel));
      expect(textSizeOf(screen.getByText('factory-review'))).toEqual(['text-body']);
    });
  });

  describe('when drawn as a row', () => {
    it('keeps the caption size', () => {
      render(<SkillMessage activation={activation} />);

      expect(textSizeOf(screen.getByText('Skill'))).toEqual(['text-caption']);
    });
  });
});
