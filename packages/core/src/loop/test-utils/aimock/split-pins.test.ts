import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RUN_STATE_MODES } from '../../../agent/durable/run-state-modes';
import type { RunStateFieldMode } from '../../../agent/durable/run-state-modes';

const scenariosDir = join(__dirname, 'scenarios');
const rows = Object.entries(RUN_STATE_MODES) as Array<[string, RunStateFieldMode]>;

/** Fields pinned outside the split scenario files, with the test that pins them. */
const PINNED_ELSEWHERE: Record<string, { file: string; ticket: string }> = {
  tools: { file: '../../../agent/durable/__tests__/evented-processor-tool-split.test.ts', ticket: 'COR-1688' },
};

function pinnedFields(): string[] {
  return readdirSync(scenariosDir)
    .filter(name => name.startsWith('split-') && name.endsWith('.scenario.test.ts'))
    .flatMap(name =>
      [...readFileSync(join(scenariosDir, name), 'utf8').matchAll(/pinLostState\(\s*'(\w+)'/g)].map(match => match[1]!),
    );
}

describe('split pins match the run-state mode table', () => {
  it('leaves no row suspected', () => {
    expect(rows.filter(([, row]) => row.status === 'suspected').map(([field]) => field)).toEqual([]);
  });

  it('pins every dropped row exactly once', () => {
    const dropped = rows.filter(([, row]) => row.status === 'dropped').map(([field]) => field);
    const pinned = [...pinnedFields(), ...Object.keys(PINNED_ELSEWHERE)];
    expect([...pinned].sort()).toEqual([...dropped].sort());
  });

  it('pins elsewhere name the table row ticket', () => {
    for (const [field, { file, ticket }] of Object.entries(PINNED_ELSEWHERE)) {
      expect(RUN_STATE_MODES[field as keyof typeof RUN_STATE_MODES]).toMatchObject({ status: 'dropped', ticket });
      const source = readFileSync(join(__dirname, file), 'utf8');
      // The ticket comment sits directly above its it.fails declaration.
      expect(source).toMatch(new RegExp(`// ${ticket}\\b[^\\n]*\\n\\s*it\\.fails\\(`));
    }
  });
});
