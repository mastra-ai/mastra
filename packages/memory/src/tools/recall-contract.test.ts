import { standardSchemaToJSONSchema } from '@mastra/core/schema';
import { estimateTokenCount } from 'tokenx';
import { describe, expect, it } from 'vitest';
import { getRetrievalInstructions } from '../processors/observational-memory/constants';
import { recallTool } from './om-tools';

// Keep the workflow and argument reference complementary: check the combined contract.
const variants = [
  ['resource', true, 2200, 920],
  ['resource', false, 1220, 700],
  ['thread', true, 2040, 810],
  ['thread', false, 1120, 570],
] as const;

describe.each(variants)('recall in %s scope (vector: %s)', (scope, vector, instructionsBudget, toolBudget) => {
  const instructions = getRetrievalInstructions(scope, undefined, vector);
  const tool = recallTool(undefined, { retrievalScope: scope, searchEnabled: vector });
  const parameters = standardSchemaToJSONSchema(tool.inputSchema!);
  const definition = { type: 'function', name: 'recall', description: tool.description, parameters };
  const fields = parameters.properties!;

  it('keeps the rules for recovering and verifying history', () => {
    const rules = [
      '## Group',
      '_range: startId:endId',
      '<observation-group>',
      'currently provided tool schema',
      'past behavior',
      'kind="reflection"',
      '_kind: reflection_',
      'lossy summaries',
      'that does not mean it did not happen',
      'Original observations can omit details',
      'specific past content',
      'repeat, show, or reproduce',
      'code, text, quotes, error messages, URLs, file paths, specific numbers',
      'verify or expand',
      'missing, ambiguous, or conflicting',
      'both event dates',
      'order, or duration',
      'plan',
      'actual start',
      'later update',
      'repeated mention',
      'assistant proposed',
      "Read the raw messages around it to find the user's decision",
      'what was discussed or decided and why, start with recall',
      'current behavior',
      'recorded reasons from your own inference',
      'high-level summary',
      "general knowledge that doesn't depend on this user's history",
      'already visible, unambiguous, and not contradicted',
      'page: 1',
      'page: -1',
      'hasNextPage',
      'hasPrevPage',
      'truncated: true',
      'token budget',
      'exact call',
      'nextCharOffset',
      'same prefix',
      'Never stop at low detail',
      'Increment the page number',
      'until `nextCharOffset` disappears',
      'Use either message ID',
      'Retrieve decisions first',
      ...(scope === 'resource'
        ? [
            "ALL of this user's conversation threads",
            'no observations yet',
            'titles and dates',
            'candidate threads',
            'check other threads before saying',
            'narrow by date',
          ]
        : ['limited to the current conversation thread']),
      ...(vector
        ? [
            'not a complete timeline',
            'missing search hit is not evidence',
            'differently worded queries',
            'date windows',
            'widen or remove',
            'verbatim',
            'stop rephrasing',
            'Excerpt already in current context',
            'Group already in current context',
            'Source range overlaps current context',
            'lower-ranked',
            'do not prove history is exhausted',
            'page both before and after',
            'first or last group ID',
            'hasMore: false',
            'not whether older raw messages exist',
            'reflections',
            'rather than guessing',
            'limit: 2',
            '5 groups by default',
            'Never interchange',
            'Stop once evidence suffices',
            'after if omitted',
            'unobserved messages',
            'marked gaps',
            'not necessarily dates mentioned',
            'search again if context was lost',
            ...(scope === 'resource' ? ['do not give up', 'indexed'] : []),
          ]
        : []),
    ];
    if (vector) {
      const fallback =
        scope === 'resource' ? 'browse raw messages or discover other threads' : 'browse raw messages in this thread';
      for (const paging of [true, false]) {
        const text = getRetrievalInstructions(scope, undefined, vector, paging);
        expect(text).toContain(`${fallback} before concluding`);
        if (!paging) expect(text).toContain("read a referenced group's source messages");
      }
    }
    for (const rule of rules) expect(instructions, rule).toContain(rule);
  });

  it('preserves the mode-specific argument contract', () => {
    const resource = scope === 'resource';
    expect(Object.keys(fields).sort()).toEqual(
      [
        'mode',
        'cursor',
        'anchor',
        'page',
        'limit',
        'detail',
        'partType',
        'toolName',
        'partIndex',
        'charOffset',
        'viewAttachment',
        ...(resource ? ['threadId'] : []),
        ...(resource || vector ? ['before', 'after'] : []),
        ...(vector ? ['query', 'groupId', 'direction'] : []),
      ].sort(),
    );
    expect(fields).toMatchObject({
      mode: {
        enum: vector ? ['messages', 'threads', 'search', 'observations'] : ['messages', 'threads'],
        description: expect.stringMatching(/messages.*default/i),
      },
      anchor: { enum: ['start', 'end'], description: expect.stringMatching(/start.*default.*oldest.*end.*newest/i) },
      cursor: { description: expect.stringMatching(/(?=.*message ID)(?=.*current thread)/) },
      page: { minimum: -50, maximum: 50, description: expect.stringMatching(/0.*1.*zero-based/i) },
      limit: { minimum: 1, maximum: 20, description: expect.stringMatching(/messages.*20/i) },
      detail: {
        enum: ['low', 'high'],
        description: expect.stringMatching(/low.*default.*truncated.*tool names.*high.*full.*arguments.*results/i),
      },
      partType: {
        enum: ['text', 'tool-call', 'tool-result', 'image', 'file'],
        description: expect.stringMatching(/messages/i),
      },
      toolName: { description: expect.stringMatching(/messages.*tool-call.*tool-result/i) },
      partIndex: { minimum: 0, description: expect.stringMatching(/cursor.*\[p0\].*\[p1\].*high/i) },
      charOffset: { minimum: 0, description: expect.stringMatching(/nextCharOffset.*compute.*cursor.*partIndex/i) },
      viewAttachment: { type: 'boolean', description: expect.stringMatching(/image.*file.*cursor.*partIndex/i) },
    });
    if (resource) expect(fields.threadId).toMatchObject({ description: expect.stringContaining('"current"') });
    if (resource || vector)
      for (const bound of ['before', 'after'])
        expect(fields[bound]).toMatchObject({ description: expect.stringContaining(bound) });
    if (vector) {
      expect(tool.description).toMatch(/oldest.first.*skipped/);
      expect(fields).toMatchObject({
        query: { description: expect.stringContaining('semantic') },
        groupId: { description: expect.stringMatching(/observation group:.*continuation/) },
        direction: {
          enum: ['before', 'after'],
          description: expect.stringMatching(/strictly.*full anchor.*following/i),
        },
        limit: { description: expect.stringMatching(/10.*compact references.*fewer/) },
      });
    }
  });

  it('bounds estimated instruction and serialized tool tokens independently', () => {
    expect(estimateTokenCount(instructions)).toBeLessThanOrEqual(instructionsBudget);
    expect(estimateTokenCount(JSON.stringify(definition))).toBeLessThanOrEqual(toolBudget);
  });
});
