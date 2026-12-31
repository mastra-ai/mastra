import { describe, expect, it } from 'vitest';
import { missingHeadlessIdsError } from './headless-ids.js';

const DOCS_LINE = 'See https://mastra.ai/reference/cli/mastra#cicd-usage';

describe('missingHeadlessIdsError', () => {
  it('names both IDs with a hint for each when both are missing', () => {
    expect(missingHeadlessIdsError({ org: true, project: true }).message).toBe(
      [
        'MASTRA_ORG_ID and MASTRA_PROJECT_ID are required when MASTRA_API_TOKEN is set.',
        '  MASTRA_ORG_ID: run `mastra auth orgs` in a signed-in terminal, copy `organizationId` from .mastra-project.json, or copy it from the Mastra dashboard.',
        '  MASTRA_PROJECT_ID: copy `projectId` from .mastra-project.json, run `mastra projects list`, or copy it from the Mastra dashboard.',
        DOCS_LINE,
      ].join('\n'),
    );
  });

  it('names only the org ID when the project ID is set', () => {
    const { message } = missingHeadlessIdsError({ org: true, project: false });

    expect(message.split('\n')[0]).toBe('MASTRA_ORG_ID is required when MASTRA_API_TOKEN is set.');
    expect(message).toContain('mastra auth orgs');
    expect(message).not.toContain('MASTRA_PROJECT_ID');
    expect(message).toContain(DOCS_LINE);
  });

  it('names only the project ID when the org ID is set', () => {
    const { message } = missingHeadlessIdsError({ org: false, project: true });

    expect(message.split('\n')[0]).toBe('MASTRA_PROJECT_ID is required when MASTRA_API_TOKEN is set.');
    expect(message).toContain('mastra projects list');
    expect(message).not.toContain('MASTRA_ORG_ID');
    expect(message).toContain(DOCS_LINE);
  });

  it('lists the other inputs a command accepts next to each missing ID', () => {
    const { message } = missingHeadlessIdsError(
      { org: false, project: true },
      { org: '--org or .mastra-project.json', project: '--project or .mastra-project.json' },
    );

    expect(message.split('\n')[0]).toBe(
      'MASTRA_PROJECT_ID (or --project or .mastra-project.json) is required when MASTRA_API_TOKEN is set.',
    );
  });
});
