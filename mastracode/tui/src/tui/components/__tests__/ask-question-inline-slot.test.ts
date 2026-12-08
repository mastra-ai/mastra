import { describe, expect, it, vi } from 'vitest';

import { AskQuestionInlineComponent } from '../ask-question-inline.js';

const plain = (lines: string[]) => lines.map(line => line.replace(/\x1b\[[0-9;]*m/g, '').trimEnd());

function ask(options?: Array<{ label: string }>) {
  const onSubmit = vi.fn();
  const onCancel = vi.fn();
  const question = new AskQuestionInlineComponent({
    question: 'Which runner?',
    options,
    inSlot: true,
    onSubmit,
    onCancel,
  });
  return { question, onSubmit, onCancel };
}

describe('AskQuestionInlineComponent answered in the prompt slot', () => {
  it('draws the options for the slot and keeps one row in the card for the answer', () => {
    const { question, onSubmit } = ask([{ label: 'Vitest' }, { label: 'Jest' }]);
    const waiting = plain(question.render(60));
    expect(waiting.join('\n')).toContain('Which runner?');
    expect(waiting.join('\n')).not.toContain('Jest');
    expect(plain(question.renderChoices(60)).join('\n')).toContain('Jest');
    expect(question.settled).toBe(false);

    question.handleInput('\x1b[B');
    question.handleInput('\r');

    expect(onSubmit).toHaveBeenCalledWith('Jest');
    expect(question.settled).toBe(true);
    const answered = plain(question.render(60));
    expect(answered).toHaveLength(waiting.length);
    expect(answered.join('\n')).toContain('✓ Jest');
  });

  it('takes a free-text answer from the input instead of a field of its own', () => {
    const { question, onSubmit } = ask();
    // Nothing to pick: the slot keeps the input, which the answer is typed into.
    expect(question.settled).toBe(true);
    expect(question.takesTypedAnswer).toBe(true);
    const waiting = plain(question.render(60));
    expect(waiting.join('\n')).toContain('Type your answer below');

    expect(question.submitTypedAnswer('   ')).toBe(false);
    expect(question.submitTypedAnswer('use vitest')).toBe(true);
    expect(onSubmit).toHaveBeenCalledWith('use vitest');
    expect(question.takesTypedAnswer).toBe(false);
    expect(plain(question.render(60))).toHaveLength(waiting.length);
  });

  it('switches a custom response to the input, closing the options', () => {
    const { question } = ask([{ label: 'Vitest' }]);
    question.handleInput('\x1b[B');
    question.handleInput('\r');
    expect(question.settled).toBe(true);
    expect(question.takesTypedAnswer).toBe(true);
  });

  it('skips on Esc while waiting for typed text', () => {
    const { question, onCancel } = ask();
    question.handleInput('\x1b');
    expect(onCancel).toHaveBeenCalled();
  });
});
