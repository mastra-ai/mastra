import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { retrieveQueryMoreInputSchemaChecked } from '../providers/salesforce/tools/retrieve-query-more.js';
import { createSalesforceTools } from '../providers/salesforce/tools.js';

function makeTools() {
  const fetchMock = vi.fn().mockImplementation(async () => Response.json({ done: true, totalSize: 0, records: [] }));
  const tools = createSalesforceTools({
    connectionId: 'conn-1',
    client: { accessToken: 'token', baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch },
  });
  return { tools, fetchMock };
}

describe('Salesforce query locator', () => {
  it.each([
    ['/services/data/v62.0/query/01gD00000000abcIAQ-2000'],
    ['/services/data/v58.0/queryAll/01gRO0000016PIAYA2-500'],
  ])('retrieve_query_more follows its own nextRecordsUrl (%s)', async nextRecordsUrl => {
    const { tools, fetchMock } = makeTools();
    const result = await tools.salesforce_retrieve_query_more!.execute!({ nextRecordsUrl }, {});
    expect(result).toMatchObject({ done: true, totalSize: 0, records: [] });
    expect(fetchMock.mock.calls[0]![0]).toBe(`https://example.test/v2/connections/conn-1/proxy${nextRecordsUrl}`);
  });

  it.each([
    // another REST resource on the instance
    ['/services/data/v62.0/sobjects/Account/001D000000K0fXOIAZ'],
    // absolute URL
    ['https://evil.example/services/data/v62.0/query/01gD00000000abcIAQ-2000'],
    // locator followed by a path extension
    ['/services/data/v62.0/query/01gD00000000abcIAQ-2000/extra'],
    // non-query endpoint entirely
    ['/services/oauth2/userinfo'],
  ])('retrieve_query_more rejects a locator for another endpoint (%s) without calling the proxy', async url => {
    const { tools, fetchMock } = makeTools();
    const result = await tools.salesforce_retrieve_query_more!.execute!({ nextRecordsUrl: url }, {});
    expect(result).toMatchObject({ error: true, message: expect.stringContaining('must be the nextRecordsUrl') });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps nextRecordsUrl required and exposes the pattern in the JSON schema the model sees', () => {
    const jsonSchema = z.toJSONSchema(retrieveQueryMoreInputSchemaChecked);
    expect(jsonSchema.required).toContain('nextRecordsUrl');
    expect(jsonSchema.properties?.nextRecordsUrl).toMatchObject({
      type: 'string',
      pattern: expect.stringContaining('services\\/data'),
      description: expect.stringContaining('nextRecordsUrl'),
    });
  });
});
