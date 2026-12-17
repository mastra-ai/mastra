import { FACTORY_SESSION_TOOLS } from '@internal/factory-contract';
import { describe, expect, it } from 'vitest';

import { createFactoryTools } from '../tools/index.js';
import { createFactorySandboxTools } from '../tools/sandbox-tools.js';
import type { FactoryToolScope } from '../tools/scope.js';

const scope: FactoryToolScope = {
  orgId: 'org-1',
  factoryProjectId: 'project-1',
  userId: 'user-1',
  sessionId: 'session-1',
  resourceId: 'session-1',
  threadId: 'thread-1',
  kind: 'user',
  interactive: true,
};

describe('the built-in tool catalog', () => {
  it('lists every Factory tool a person’s session gets except the one that moves cards, and no other', () => {
    const built = Object.keys({
      ...createFactoryTools({ scope, deps: {} as never }),
      ...createFactorySandboxTools(scope, {} as never),
    }).filter(id => id !== 'factory_transition_work_item');
    const listed = FACTORY_SESSION_TOOLS.filter(tool => tool.group === 'factory').map(tool => tool.id);
    expect(built.sort()).toEqual([...listed].sort());
  });

  it('lists each tool once, with a label', () => {
    const ids = FACTORY_SESSION_TOOLS.map(tool => tool.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const tool of FACTORY_SESSION_TOOLS) expect(tool.label.trim()).not.toBe('');
  });
});
