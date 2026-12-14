import { test } from 'vitest';

import type { RequestContext } from '../request-context';
import { createScorer } from './base';
import { notScorable } from './not-scorable';

const model = 'anthropic/claude-haiku-5-5';
const cache = { anthropic: { cacheControl: { type: 'ephemeral' as const } } };
const typedInstructions = ({ requestContext }: { requestContext: RequestContext<{ report: string }> }) =>
  requestContext.get('report');

test('judge instructions accept the same forms as agent instructions', () => {
  const forms = [
    { model, instructions: 'Score the report.' },
    { model, instructions: ['Score the report.', 'Use a 0 to 1 scale.'] },
    { model, instructions: { role: 'system' as const, content: 'Score the report.', providerOptions: cache } },
    { model, instructions: [{ role: 'system' as const, content: 'Score the report.', providerOptions: cache }] },
    { model, instructions: typedInstructions },
  ];

  for (const judge of forms) {
    createScorer({ id: 'report-judge', description: 'Scores a report', judge });
  }
});

test('judge instructions reject other types', () => {
  // @ts-expect-error instructions must be text, system messages, or a function that returns them
  createScorer({ id: 'report-judge', description: 'Scores a report', judge: { model, instructions: 42 } });
});

test('preprocess and analyze results must be objects', () => {
  const scorer = createScorer({ id: 'len', description: 'Scores length' });

  interface Analysis {
    length: number;
  }
  scorer.preprocess(() => ({ text: 'some text' }));
  scorer.preprocess(async () => ({ text: 'some text' }));
  scorer.preprocess(({ run }) => (run.output ? { text: 'some text' } : notScorable('no output')));
  scorer.analyze((): Analysis => ({ length: 9 }));
  scorer.preprocess(() => undefined);
  scorer.preprocess(() => {});
  scorer.analyze(async () => {});
  scorer.analyze(({ run }) => (run.output ? { length: 9 } : undefined));

  // @ts-expect-error preprocess must return an object; wrap the string, e.g. { text }
  scorer.preprocess(() => 'some text');
  // @ts-expect-error preprocess must return an object
  scorer.preprocess(async () => 42);
  // @ts-expect-error preprocess must return an object
  scorer.preprocess(() => null);
  // @ts-expect-error analyze must return an object
  scorer.analyze(() => 'some text');
});
