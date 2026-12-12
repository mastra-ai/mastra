export const TRIAGE_COMMENT_MARKER = '<!-- mastra-factory-triage -->';

const TYPES = new Set([
  'bug',
  'feature request',
  'docs',
  'question/support',
  'maintenance',
  'duplicate',
  'resolved',
  'invalid',
  'spam',
  'out-of-scope',
  'other',
]);
const ROUTE =
  /^(Plan fix|Await approval|Ask author for info|Close as (?:duplicate|resolved|invalid|spam|out-of-scope)|Answer provided \/ close|No transition \/ refresh|Other)$/;
const SEVERITY = /^(●○○○ low|●●○○ medium|●●●○ high|●●●● critical)$/;
const LEVEL = /^(●○○ low|●●○ medium|●●● high)$/;
const SESSION_FOOTER_LINE = /^(<!-- mastra-factory-session -->|<sub>\[Factory session\]\([^)\s]*\)<\/sub>)$/;
const HEADER = ['Type', 'Severity', 'Confidence', 'Effort', 'Impact', 'Route'];

function cells(line: string | undefined): string[] | undefined {
  const trimmed = line?.trim();
  if (!trimmed?.startsWith('|') || !trimmed.endsWith('|')) return undefined;
  return trimmed
    .slice(1, -1)
    .split('|')
    .map(cell => cell.trim());
}

/**
 * The ways a triage comment body breaks the output contract of the
 * factory-triage skill: either the pending `### Triage in progress` summary or
 * the final handoff headed by the ratings table. Empty when the body conforms.
 */
export function triageCommentFormatProblems(body: string): string[] {
  if (!body.startsWith(TRIAGE_COMMENT_MARKER)) return [`The body must start with ${TRIAGE_COMMENT_MARKER}.`];
  const lines = body.slice(TRIAGE_COMMENT_MARKER.length).split('\n');
  const start = lines.findIndex(line => line.trim() !== '');
  if (start === -1) return ['The body has nothing after the marker.'];

  if (lines[start]!.trim() === '### Triage in progress') {
    const summary = lines
      .slice(start + 1)
      .map(line => line.trim())
      .filter(line => line !== '' && !SESSION_FOOTER_LINE.test(line));
    if (summary.length === 0) {
      return ['The pending summary needs a sentence restating the report after `### Triage in progress`.'];
    }
    return summary.some(line => /^(#{1,6}(\s|$)|\||<|```|[-*+] |\d+\. )/.test(line))
      ? [
          'The pending summary is one or two plain sentences restating the report; headings, tables, lists, code and HTML belong in the final handoff.',
        ]
      : [];
  }

  const header = cells(lines[start]);
  if (!header || header.join('|') !== HEADER.join('|')) {
    return [
      'After the marker, the body must be either `### Triage in progress` with a short summary, or the final handoff starting with the ratings table header `| Type | Severity | Confidence | Effort | Impact | Route |`.',
    ];
  }

  const problems: string[] = [];
  const separator = cells(lines[start + 1]);
  if (!separator || separator.length !== HEADER.length || !separator.every(cell => /^:?-+:?$/.test(cell))) {
    problems.push('The ratings table header must be followed by a separator row with six columns.');
  }
  const row = cells(lines[start + 2]);
  if (!row || row.length !== HEADER.length) {
    problems.push('The ratings table needs exactly one row with six cells.');
  } else {
    const [type, severity, confidence, effort, impact, route] = row as [string, string, string, string, string, string];
    if (!TYPES.has(type.toLowerCase())) problems.push(`Type "${type}" is not one of the allowed types.`);
    if (!SEVERITY.test(severity)) {
      problems.push(`Severity "${severity}" must be one of: ●○○○ low, ●●○○ medium, ●●●○ high, ●●●● critical.`);
    }
    for (const [name, value] of [
      ['Confidence', confidence],
      ['Effort', effort],
      ['Impact', impact],
    ] as const) {
      if (!LEVEL.test(value)) problems.push(`${name} "${value}" must be one of: ●○○ low, ●●○ medium, ●●● high.`);
    }
    if (!ROUTE.test(route)) problems.push(`Route "${route}" is not one of the allowed routes.`);
  }

  if (cells(lines[start + 3])) problems.push('The ratings table has exactly one row; remove the extra rows.');

  const rest = lines.slice(start + 3).map(line => line.trim());
  const summaryIndex = rest.indexOf('### Summary');
  const nextStepIndex = rest.findIndex(line => line.startsWith('**Next step:**'));
  const opens = rest.flatMap((line, index) => (line === '<details>' ? [index] : []));
  const closes = rest.flatMap((line, index) => (line === '</details>' ? [index] : []));
  if (summaryIndex === -1) problems.push('The handoff needs a `### Summary` section after the table.');
  if (nextStepIndex === -1) problems.push('The handoff needs a `**Next step:**` line.');
  const detailsIndex = opens[0];
  if (
    opens.length !== 1 ||
    closes.length !== 1 ||
    detailsIndex === undefined ||
    closes[0]! < detailsIndex ||
    rest[detailsIndex + 1] !== '<summary><strong>Details</strong></summary>'
  ) {
    problems.push('Everything else belongs in one collapsed `<details>` block titled `Details`.');
  } else if (summaryIndex > detailsIndex || nextStepIndex > detailsIndex) {
    problems.push('`### Summary` and `**Next step:**` come before the `<details>` block so they stay visible.');
  }
  return problems;
}
