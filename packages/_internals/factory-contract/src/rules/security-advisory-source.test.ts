import { describe, expect, it } from 'vitest';
import {
  externalSourceForWorkItem,
  externallyAuthoredWorkItem,
  factoryRuleSourceForWorkItem,
  workItemSource,
} from './types.js';

const source = externalSourceForWorkItem('github-security-advisory', 'acme/app#GHSA-aaaa-bbbb-cccc');

describe('github security advisory source', () => {
  it('round-trips through the external source', () => {
    expect(source).toMatchObject({ integrationId: 'github', type: 'security-advisory' });
    expect(workItemSource(source)).toBe('github-security-advisory');
    expect(factoryRuleSourceForWorkItem('github-security-advisory')).toBe('securityAdvisory');
  });

  it('is written by an outsider unless its author is stamped trusted', () => {
    expect(externallyAuthoredWorkItem({ externalSource: source, metadata: null })).toBe(true);
    expect(externallyAuthoredWorkItem({ externalSource: source, metadata: { authorTrusted: true } })).toBe(false);
  });
});
