import { describe, expect, it } from 'vitest';
import { triageCommentFormatProblems } from './triage-comment-format.js';

const handoff = (
  row = '| Bug    | ●●●○ high         | ●●● high       | ●○○ low        | ●●● high       | Plan fix |',
) =>
  `<!-- mastra-factory-triage -->

| Type   | Severity          | Confidence     | Effort         | Impact         | Route   |
| ------ | ----------------- | -------------- | -------------- | -------------- | ------- |
${row}

### Summary

Aborting a durable agent run after a provider error crashes the process.

**Next step:** Plan the narrow guard in the delayed promise.

<details>
<summary><strong>Details</strong></summary>

**Root cause** — chained rejection nothing awaits.

</details>
`;

describe('triageCommentFormatProblems', () => {
  it('accepts the pending summary and the final handoff', () => {
    expect(triageCommentFormatProblems('<!-- mastra-factory-triage -->\n\n### Triage in progress\n\nA crash.')).toEqual(
      [],
    );
    expect(triageCommentFormatProblems(handoff())).toEqual([]);
    expect(
      triageCommentFormatProblems(
        handoff('| Duplicate | ●○○○ low | ●●○ medium | ●○○ low | ●○○ low | Close as duplicate |'),
      ),
    ).toEqual([]);
  });

  it('accepts the handoff with a session footer already appended', () => {
    const body = `${handoff()}\n<!-- mastra-factory-session -->\n<sub>[Factory session](https://x.test/s)</sub>\n`;
    expect(triageCommentFormatProblems(body)).toEqual([]);
  });

  it('rejects a free-form write-up that skips the ratings table', () => {
    const problems = triageCommentFormatProblems(
      '<!-- mastra-factory-triage -->\nTriage complete. This handoff supersedes the earlier automated comment.\n\n## Verdict\nConfirmed regression.\n\n## Effort\nLow–medium.',
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('| Type | Severity | Confidence | Effort | Impact | Route |');
  });

  it('names each rating that is missing its dots or uses an unknown value', () => {
    const problems = triageCommentFormatProblems(
      handoff('| Regression | high | ●●● high | low–medium | ●●○ medium | Ship it |'),
    );
    expect(problems).toEqual([
      'Type "Regression" is not one of the allowed types.',
      'Severity "high" must be one of: ●○○○ low, ●●○○ medium, ●●●○ high, ●●●● critical.',
      'Effort "low–medium" must be one of: ●○○ low, ●●○ medium, ●●● high.',
      'Route "Ship it" is not one of the allowed routes.',
    ]);
  });

  it('requires the summary, next step, and collapsed details', () => {
    const body = handoff()
      .replace('### Summary', '## Summary')
      .replace('**Next step:**', 'Next:')
      .replace('<details>', '');
    expect(triageCommentFormatProblems(body)).toEqual([
      'The handoff needs a `### Summary` section after the table.',
      'The handoff needs a `**Next step:**` line.',
      'Everything else belongs in one collapsed `<details>` block titled `Details`.',
    ]);
  });

  it('rejects an unmarked or empty body', () => {
    expect(triageCommentFormatProblems('### Triage in progress\n\nA crash.')).toHaveLength(1);
    expect(triageCommentFormatProblems('<!-- mastra-factory-triage -->\n')).toEqual([
      'The body has nothing after the marker.',
    ]);
  });
});
