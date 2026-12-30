// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { SkillMessage } from '../skill-message';

afterEach(cleanup);

describe('SkillMessage', () => {
  it('reads a step wrapped in the SKILL.md as one line', () => {
    render(
      <SkillMessage
        defaultOpen
        activation={{
          name: 'review',
          instructions: '1. Read the whole diff before\n   writing a comment.\n2. Report.',
        }}
      />,
    );

    expect(screen.getByText(/Read the whole diff/).querySelector('br')).toBeNull();
  });
});
