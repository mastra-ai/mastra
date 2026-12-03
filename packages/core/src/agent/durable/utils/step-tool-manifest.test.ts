import { describe, expect, it } from 'vitest';

import { serializeDurableOptions, serializeToolsetToolOwners } from './serialize-state';
import { buildStepToolManifest } from './step-tool-manifest';

describe('toolset tool owners', () => {
  it('survive JSON and name the toolset in the step manifest, later toolsets winning', () => {
    const tools = { search: {}, fetch: {}, lookup: {}, client: {}, added: {} };
    const owners = serializeToolsetToolOwners({ web: { search: {}, fetch: {} }, research: { search: {} } });
    const options = JSON.parse(JSON.stringify(serializeDurableOptions({ toolsetToolOwners: owners })));

    expect(
      buildStepToolManifest({
        tools,
        processorOrigins: { added: 'adds-tool' },
        toolsetToolOwners: options.toolsetToolOwners,
        clientToolNames: ['client'],
      }),
    ).toEqual({
      search: 'toolset:research',
      fetch: 'toolset:web',
      lookup: 'agent',
      client: 'client',
      added: 'processor:adds-tool',
    });
  });

  it('is undefined without toolsets', () => {
    expect(serializeToolsetToolOwners(undefined)).toBeUndefined();
    expect(serializeToolsetToolOwners({ empty: {} })).toBeUndefined();
  });
});

describe('buildStepToolManifest', () => {
  it('is an empty manifest when the step offered no tools', () => {
    const empty = { processorOrigins: undefined, toolsetToolOwners: undefined, clientToolNames: undefined };
    expect(buildStepToolManifest({ ...empty, tools: undefined })).toEqual({});
    expect(buildStepToolManifest({ ...empty, tools: {} })).toEqual({});
  });
});
