import type { LongMemEvalQuestion } from '../data/types';
import { MockLanguageModelV2 } from './mock-model';

export const testQuestions: LongMemEvalQuestion[] = [
  {
    question_id: 'test-q1',
    question_type: 'single-session-user',
    question: 'What is my favorite color?',
    answer: 'Blue',
    question_date: '2024-01-01',
    haystack_session_ids: ['session-1'],
    haystack_dates: ['2024-01-01'],
    haystack_sessions: [
      [
        { role: 'user', content: 'My favorite color is blue', has_answer: true },
        { role: 'assistant', content: 'I understand your favorite color is blue.' },
      ],
    ],
    answer_session_ids: ['session-1'],
  },
  {
    question_id: 'test-q2',
    question_type: 'multi-session',
    question: 'What did I say about my pet?',
    answer: 'You have a cat named Fluffy',
    question_date: '2024-01-02',
    haystack_session_ids: ['session-2', 'session-3'],
    haystack_dates: ['2024-01-01', '2024-01-02'],
    haystack_sessions: [
      [
        { role: 'user', content: 'I have a pet', has_answer: false },
        { role: 'assistant', content: 'What kind of pet do you have?' },
      ],
      [
        { role: 'user', content: 'It is a cat named Fluffy', has_answer: true },
        { role: 'assistant', content: 'Fluffy is a lovely name for a cat!' },
      ],
    ],
    answer_session_ids: ['session-3'],
  },
] as LongMemEvalQuestion[];

/** Text model that always answers `text`, standing in for remote LLMs in command tests. */
export function createTextModel(text: string) {
  return new MockLanguageModelV2({
    doGenerate: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      finishReason: 'stop',
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      content: [{ type: 'text', text }],
      warnings: [],
    }),
  });
}

/** Spinner stand-in: every method is a no-op that returns the spinner. */
export function createSpinner() {
  const spinner: any = new Proxy(
    { text: '' },
    {
      get: (target, prop) => (prop in target ? (target as any)[prop] : () => spinner),
    },
  );
  return spinner;
}
