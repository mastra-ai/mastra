// Kept identical in stores/cloudflare-d1/src/storage/transactions and stores/cloudflare/src/do/storage/transactions.
import type { SqlCondition, SqlParam } from '../sql-builder';

export type Row = Record<string, unknown>;

export interface Statement {
  sql: string;
  params: SqlParam[];
}

/** What a transaction body decided from its reads. */
export interface TransactionPlan<T> {
  /**
   * Conditions that hold while everything the body read is unchanged. D1 can't keep a transaction open while
   * the body decides, so it checks them in the batch that writes, and runs the body again when one fails.
   * A Durable Object runs the body inside its transaction and doesn't need them.
   */
  guards?: SqlCondition[];
  /** Written all or nothing. */
  statements?: Statement[];
  /** The transaction's result, from the rows each statement returned. May throw to report a refusal. */
  result: (rows: Row[][]) => T;
}

/**
 * Yields the statements to read, receives their rows, and returns the plan. Statements yielded together read one
 * snapshot of the database. It can run more than once, and must not await: a Durable Object transaction is synchronous.
 */
export type TransactionBody<T> = Generator<Statement[], TransactionPlan<T>, Row[][]>;

export function* read(...statements: Statement[]): Generator<Statement[], Row[][], Row[][]> {
  return yield statements;
}

/** A body that only writes. */
// eslint-disable-next-line require-yield -- reads nothing
export function* write(statements: Statement[]): TransactionBody<void> {
  return { statements, result: () => undefined };
}
