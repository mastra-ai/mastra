import { describe, expect, it } from 'vitest';
import type { QueryResult, QueryValues, TxClient } from '../../client';
import { RecordingDbClientBase } from './test-utils';
import { MemoryPG } from './index';

/**
 * Fake client for the per-step OM writes. `retired` holds ids a rollover has superseded, each
 * mapped to its successor; the single-statement write matches only rows that are still live.
 */
class OMWriteClient extends RecordingDbClientBase {
  transactions = 0;
  constructor(private readonly retired: Record<string, string> = {}) {
    super();
  }

  override async query(query: string, values?: QueryValues): Promise<QueryResult> {
    this.queries.push({ query, values });
    const id = (values as unknown[]).at(-1) as string;
    return { rowCount: id in this.retired ? 0 : 1, rows: [] } as unknown as QueryResult;
  }

  override async tx<T>(callback: (t: TxClient) => Promise<T>): Promise<T> {
    this.transactions++;
    return callback(this as unknown as TxClient);
  }

  override async oneOrNone<T = any>(query: string, values?: QueryValues): Promise<T | null> {
    this.queries.push({ query, values });
    const [arg] = values as string[];
    if (query.includes('"lookupKey" = $1')) return { id: 'head', lookupKey: arg, supersededBy: null } as T;
    return { id: arg, lookupKey: 'key', supersededBy: this.retired[arg!] ?? null } as T;
  }

  override async none(query: string, values?: QueryValues): Promise<null> {
    this.queries.push({ query, values });
    return null;
  }
}

describe('PostgreSQL per-step observational memory writes', () => {
  it.each([
    ['pending tokens', (m: MemoryPG) => m.setPendingMessageTokens('live', 42)],
    ['buffering flag', (m: MemoryPG) => m.setBufferingObservationFlag('live', true)],
    ['buffering flag with a boundary', (m: MemoryPG) => m.setBufferingObservationFlag('live', false, 321)],
  ])('writes the %s of a live record in one statement, without a transaction', async (_name, write) => {
    const client = new OMWriteClient();
    await write(new MemoryPG({ client }));

    expect(client.transactions).toBe(0);
    expect(client.queries).toHaveLength(1);
    expect(client.queries[0]!.query).toMatch(/^UPDATE .* WHERE id = \$\d+ AND "supersededBy" IS NULL$/);
  });

  it.each([
    ['pending tokens', (m: MemoryPG) => m.setPendingMessageTokens('old', 42), [42]],
    ['buffering flag', (m: MemoryPG) => m.setBufferingObservationFlag('old', true, 321), [true, 321]],
  ])('redirects the %s of a retired record to the head under a row lock', async (_name, write, written) => {
    const client = new OMWriteClient({ old: 'head' });
    await write(new MemoryPG({ client }));

    expect(client.transactions).toBe(1);
    const update = client.queries.at(-1)!;
    expect(update.query).toMatch(/^UPDATE /);
    expect(update.values).toEqual([...written, expect.any(String), expect.any(String), 'head']);
  });
});
