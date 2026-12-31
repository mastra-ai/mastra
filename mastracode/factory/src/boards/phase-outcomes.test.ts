import { describe, expect, it } from 'vitest';
import {
  countOutcome,
  OUTCOME_COUNTS_METADATA_KEY,
  OUTCOME_RECORDS_METADATA_KEY,
  storedOutcomeCounts,
  storedOutcomeRecords,
} from './phase-outcomes.js';

describe('countOutcome', () => {
  it('counts an outcome whose key matches an inherited object property from zero', () => {
    const once = countOutcome({}, 'review', 'constructor');
    const twice = countOutcome(once, 'review', 'constructor');

    expect(twice).toEqual({ review: { constructor: 2 } });
    expect(storedOutcomeCounts({ [OUTCOME_COUNTS_METADATA_KEY]: twice })).toEqual({ review: { constructor: 2 } });
  });

  it('replaces an inherited-property outcome reported earlier in the same visit', () => {
    const counts = countOutcome(countOutcome({}, 'review', 'toString'), 'review', 'approve', 'toString');

    expect(counts).toEqual({ review: { approve: 1 } });
  });
});

describe('storedOutcomeRecords', () => {
  const record = {
    outcome: 'approve',
    label: 'Approved',
    to: 'review',
    reason: 'Looks good.',
    at: '2030-01-01T00:00:00.000Z',
    context: 'review',
    sentBack: false,
  };

  it('drops optional fields of the wrong type and keeps the record', () => {
    const records = storedOutcomeRecords({
      [OUTCOME_RECORDS_METADATA_KEY]: { review: { ...record, headSha: 42, details: ['x'], changeRequestNumber: '7' } },
    });

    expect(records).toEqual({ review: record });
  });

  it('keeps optional fields of the right type', () => {
    const full = { ...record, headSha: 'abc', details: 'Fix it.', changeRequestNumber: 7 };
    expect(storedOutcomeRecords({ [OUTCOME_RECORDS_METADATA_KEY]: { review: full } })).toEqual({ review: full });
  });
});
