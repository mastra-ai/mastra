import { describe, expect, it } from 'vitest';

import { boardAgentsOf } from './board-agents.js';

describe("Factory's code agent among the agents a host lists", () => {
  it('keeps its own name when the host lists it without one', () => {
    expect(boardAgentsOf([{ id: 'code-agent' }, { id: 'support-agent' }])).toEqual([
      { id: 'code-agent', name: 'Code agent' },
      { id: 'support-agent' },
    ]);
  });

  it('takes the name the host gives it', () => {
    expect(boardAgentsOf([{ id: 'code-agent', name: 'Mastra Code' }])).toEqual([
      { id: 'code-agent', name: 'Mastra Code' },
    ]);
  });

  it('keeps its own name when the host lists it with an undefined one', () => {
    expect(boardAgentsOf([{ id: 'code-agent', name: undefined }])).toStrictEqual([
      { id: 'code-agent', name: 'Code agent' },
    ]);
  });
});
