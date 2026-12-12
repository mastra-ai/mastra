import { describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../../db';
import { AgentsPG } from '.';

/**
 * `getLatestVersions` resolves a whole list of agents with one query. The client is mocked because
 * what the test pins is the read, not PostgreSQL: one statement for however many agents are listed,
 * picking each agent's highest version in the database rather than reading every version back.
 */
describe('AgentsPG.getLatestVersions', () => {
  it('reads the latest version of every listed agent in one query', async () => {
    const manyOrNone = vi.fn().mockResolvedValue([
      { id: 'one-v2', agentId: 'one', versionNumber: 2, name: 'One v2', instructions: 'second' },
      { id: 'two-v1', agentId: 'two', versionNumber: 1, name: 'Two v1', instructions: 'first' },
    ]);
    const agents = new AgentsPG({ client: { manyOrNone } as unknown as DbClient });

    const latest = await agents.getLatestVersions(['one', 'two', 'missing']);

    expect(manyOrNone).toHaveBeenCalledTimes(1);
    expect([...latest.keys()].sort()).toEqual(['one', 'two']);
    expect(latest.get('one')).toMatchObject({ id: 'one-v2', versionNumber: 2, name: 'One v2' });
    expect(latest.get('two')).toMatchObject({ id: 'two-v1', versionNumber: 1, name: 'Two v1' });

    const [sql, args] = manyOrNone.mock.calls[0] as [string, string[]];
    expect(sql).toContain('DISTINCT ON ("agentId")');
    expect(sql).toContain('ORDER BY "agentId", "versionNumber" DESC');
    expect(args).toEqual(['one', 'two', 'missing']);
  });

  it('reads nothing when no agent is listed', async () => {
    const manyOrNone = vi.fn();
    const agents = new AgentsPG({ client: { manyOrNone } as unknown as DbClient });

    const latest = await agents.getLatestVersions([]);

    expect(latest.size).toBe(0);
    expect(manyOrNone).not.toHaveBeenCalled();
  });
});
