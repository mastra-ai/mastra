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

  it('matches toolset and client names as the model sees them, formatted', () => {
    expect(
      buildStepToolManifest({
        tools: { 'tickets_find-one': {}, my_client: {} },
        processorOrigins: undefined,
        toolsetToolOwners: { 'tickets.find-one': 'tickets' },
        clientToolNames: ['my.client'],
      }),
    ).toEqual({ 'tickets_find-one': 'toolset:tickets', my_client: 'client' });
  });

  it("leaves out tools hidden by the step's activeTools", () => {
    expect(
      buildStepToolManifest({
        tools: { echo: {}, note: {} },
        activeTools: ['echo'],
        processorOrigins: { note: 'adds-note' },
        toolsetToolOwners: undefined,
        clientToolNames: undefined,
      }),
    ).toEqual({ echo: 'agent' });
  });
});
