import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { runSmokeTests } from '../../scripts/smoke-test/runner.js';

// The Salesforce smoke scenario runs against a real HTTP server standing in
// for the Mastra platform. Salesforce's composite and sObject-collection
// endpoints answer HTTP 200 even when individual subrequests fail, so these
// tests pin down that the scenario reads per-item success out of the response
// bodies instead of trusting the status code, and that cleanup both survives
// intermediate vendor errors and refuses to pass on an empty delete result.

const connection = {
  id: 'sf_test',
  integrationId: 'salesforce',
  status: 'active',
  connectedByUserId: 'user_1',
  connectedAt: '2026-01-01T00:00:00Z',
  createdAt: '2026-01-01T00:00:00Z',
  accountLabel: 'acme',
  displayName: null,
  resourceId: null,
};

const integration = {
  id: 'salesforce',
  provider: 'salesforce',
  displayName: 'Salesforce',
  logoUrl: '',
  authType: 'OAUTH2',
  authFields: [],
  capabilities: { proxy: true, webhooks: false, mcp: false },
  surfaces: ['tools'],
  comingSoon: false,
  minConnectVersion: null,
};

const PROXY_PREFIX = `/v2/connections/${connection.id}/proxy`;

const ACCOUNT_ID = '001D000000K0fXOIAZ';
const CONTACT_IDS = ['003D000000QaQaQAA1', '003D000000QaQaQAA2'] as const;

type Answer = { status: number; body?: unknown };

/**
 * Vendor-side failure the fake Salesforce simulates for a run:
 * - per-item: composite/batch/graph/collection calls answer HTTP 200 whose
 *   bodies carry subrequest/record failures.
 * - update-collection-500: the contact update collection PATCH explodes with
 *   an HTTP 500, an intermediate hard error before cleanup.
 * - empty-delete: the cleanup delete answers HTTP 200 with no per-record
 *   results at all, i.e. nothing was actually deleted.
 */
let failureMode: 'none' | 'per-item' | 'update-collection-500' | 'empty-delete';

function answer(method: string | undefined, target: string, body: string): Answer {
  const [path = '/'] = target.split('?');
  const perItem = failureMode === 'per-item';

  if (method === 'GET') {
    if (path === '/services/data') {
      return { status: 200, body: [{ version: '63.0', label: 'Winter 26', url: '/services/data/v63.0' }] };
    }
    if (path === '/services/oauth2/userinfo') {
      return { status: 200, body: { user_id: '005D0000001KyEIIA0', organization_id: '00DD0000000Fc7GMAS' } };
    }
    if (path === '/services/data/v60.0/limits') {
      return { status: 200, body: { DailyApiRequests: { Max: 100000, Remaining: 99000 } } };
    }
    if (path === '/services/data/v59.0/sobjects') {
      return {
        status: 200,
        body: {
          encoding: 'UTF-8',
          maxBatchSize: 200,
          sobjects: [
            {
              name: 'Account',
              label: 'Account',
              custom: false,
              createable: true,
              deletable: true,
              updateable: true,
              queryable: true,
              searchable: true,
            },
          ],
        },
      };
    }
    if (path === '/services/data/v58.0/sobjects/Account/describe') {
      return {
        status: 200,
        body: {
          name: 'Account',
          label: 'Account',
          labelPlural: 'Accounts',
          fields: [{ name: 'Id', label: 'Account ID', type: 'id' }],
        },
      };
    }
    if (path === '/services/data/v63.0/sobjects/Account/') {
      return { status: 200, body: { objectDescribe: { name: 'Account', label: 'Account' }, recentItems: [] } };
    }
    if (path === '/services/data/v60.0/recent') return { status: 200, body: [] };
    if (path === '/services/data/v63.0/query') {
      return { status: 200, body: { totalSize: 0, done: true, records: [] } };
    }
    if (path === '/services/data/v60.0/queryAll') {
      return { status: 200, body: { totalSize: 0, done: true, records: [] } };
    }
    if (path === '/services/data/v58.0/search') return { status: 200, body: {} };
    if (path === '/services/data/v59.0/parameterizedSearch') return { status: 200, body: { searchRecords: [] } };
    if (path === '/services/data/v60.0/quickActions') {
      return { status: 200, body: [{ name: 'LogACall', label: 'Log a Call', type: 'Create' }] };
    }
    if (path === '/services/data/v59.0/quickActions/LogACall/defaultValues') {
      return { status: 200, body: { Subject: 'Call' } };
    }
    if (path.startsWith('/services/data/v63.0/query/')) {
      // The retrieve_query_more probe uses a well-formed but expired locator.
      return { status: 404, body: [{ errorCode: 'INVALID_QUERY_LOCATOR', message: 'invalid query locator' }] };
    }
    if (path === `/services/data/v62.0/sobjects/Account/${ACCOUNT_ID}`) {
      return {
        status: 200,
        body: { attributes: { type: 'Account', url: path }, Id: ACCOUNT_ID, Name: 'smoke account' },
      };
    }
    if (path === `/services/data/v60.0/sobjects/Account/Id/${ACCOUNT_ID}`) {
      return {
        status: 200,
        body: { attributes: { type: 'Account', url: path }, Id: ACCOUNT_ID, Name: 'smoke account' },
      };
    }
    return { status: 404, body: [{ errorCode: 'NOT_FOUND', message: `unexpected GET ${path}` }] };
  }

  if (method === 'POST') {
    if (path === '/services/data/v59.0/sobjects/Account/') {
      return { status: 201, body: { id: ACCOUNT_ID, success: true, errors: [] } };
    }
    if (path === '/services/data/v59.0/composite') {
      // Composite always answers HTTP 200; failures live per subresponse.
      return {
        status: 200,
        body: {
          compositeResponse: [
            perItem
              ? {
                  body: [{ errorCode: 'NOT_FOUND', message: 'The requested resource does not exist' }],
                  httpStatusCode: 404,
                  referenceId: 'readAccount',
                }
              : { body: { Id: ACCOUNT_ID }, httpStatusCode: 200, referenceId: 'readAccount' },
          ],
        },
      };
    }
    if (path === '/services/data/v57.0/composite/batch') {
      return {
        status: 200,
        body: perItem
          ? {
              hasErrors: true,
              results: [
                { statusCode: 200, result: {} },
                { statusCode: 404, result: [{ errorCode: 'NOT_FOUND', message: 'resource does not exist' }] },
              ],
            }
          : {
              hasErrors: false,
              results: [
                { statusCode: 200, result: {} },
                { statusCode: 200, result: { Id: ACCOUNT_ID } },
              ],
            },
      };
    }
    if (path === '/services/data/v66.0/composite/graph') {
      return {
        status: 200,
        body: {
          graphs: [
            perItem
              ? {
                  graphId: 'smokeGraph',
                  graphResponse: {
                    compositeResponse: [
                      {
                        body: [{ errorCode: 'PROCESSING_HALTED', message: 'rolled back' }],
                        httpStatusCode: 400,
                        referenceId: 'patchAccount',
                      },
                    ],
                  },
                  isSuccessful: false,
                }
              : {
                  graphId: 'smokeGraph',
                  graphResponse: {
                    compositeResponse: [{ body: null, httpStatusCode: 204, referenceId: 'patchAccount' }],
                  },
                  isSuccessful: true,
                },
          ],
        },
      };
    }
    if (path === '/services/data/v63.0/composite/sobjects') {
      // Contact collection create: both records succeed in every mode so the
      // later collection steps and cleanup always have both ids to work with.
      return {
        status: 200,
        body: CONTACT_IDS.map(id => ({ id, success: true, errors: [] })),
      };
    }
    return { status: 404, body: [{ errorCode: 'NOT_FOUND', message: `unexpected POST ${path}` }] };
  }

  if (method === 'PATCH') {
    if (path === `/services/data/v63.0/sobjects/Account/${ACCOUNT_ID}`) return { status: 204 };
    if (path === `/services/data/v60.0/sobjects/Account/Id/${ACCOUNT_ID}`) return { status: 204 };
    if (path === `/services/data/v59.0/sobjects/Account/Id/${ACCOUNT_ID}`) return { status: 204 };
    if (path === '/services/data/v59.0/composite/sobjects') {
      if (failureMode === 'update-collection-500') {
        return { status: 500, body: [{ errorCode: 'UNKNOWN_EXCEPTION', message: 'internal server error' }] };
      }
      // Collection update answers HTTP 200 even when records fail.
      return {
        status: 200,
        body: perItem
          ? [
              { id: CONTACT_IDS[0], success: true, errors: [] },
              {
                success: false,
                errors: [{ statusCode: 'MALFORMED_ID', message: 'malformed id', fields: ['Id'] }],
              },
            ]
          : CONTACT_IDS.map(id => ({ id, success: true, errors: [] })),
      };
    }
    if (path === '/services/data/v63.0/composite/sobjects/Contact/Id') {
      return {
        status: 200,
        body: perItem
          ? [
              { id: CONTACT_IDS[0], success: true, created: false },
              { success: false, errors: [{ statusCode: 'DUPLICATE_EXTERNAL_ID', message: 'duplicate external id' }] },
            ]
          : CONTACT_IDS.map(id => ({ id, success: true, created: false })),
      };
    }
    return { status: 404, body: [{ errorCode: 'NOT_FOUND', message: `unexpected PATCH ${path}` }] };
  }

  if (method === 'DELETE') {
    if (path === '/services/data/v63.0/composite/sobjects') {
      if (failureMode === 'empty-delete') return { status: 200, body: [] };
      return { status: 200, body: CONTACT_IDS.map(id => ({ id, success: true })) };
    }
    if (path === `/services/data/v63.0/sobjects/Account/${ACCOUNT_ID}`) return { status: 204 };
    return { status: 404, body: [{ errorCode: 'NOT_FOUND', message: `unexpected DELETE ${path} ${body}` }] };
  }

  return { status: 405, body: [{ errorCode: 'METHOD_NOT_ALLOWED', message: `unexpected ${method} ${path}` }] };
}

describe('Salesforce smoke scenario', () => {
  let server: Server;
  let baseUrl: string;
  let requests: Array<{ method: string | undefined; target: string; body: string }>;
  let errors: string[];
  let projects = 0;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const target = request.url ?? '/';
      let body = '';
      request.on('data', chunk => (body += chunk));
      request.on('end', () => {
        const send = ({ status, body: payload }: Answer) => {
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(payload === undefined ? '' : JSON.stringify(payload));
        };
        if (target.endsWith('/connections')) return send({ status: 200, body: { connections: [connection] } });
        if (target.endsWith('/integrations')) return send({ status: 200, body: { integrations: [integration] } });
        if (!target.startsWith(PROXY_PREFIX)) return send({ status: 404, body: { error: `unexpected ${target}` } });
        const proxied = target.slice(PROXY_PREFIX.length);
        requests.push({ method: request.method, target: proxied, body });
        send(answer(request.method, proxied, body));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    server.close();
    await once(server, 'close');
  });

  beforeEach(() => {
    requests = [];
    errors = [];
    failureMode = 'none';
    vi.stubEnv('MASTRA_INTEGRATIONS_API_URL', baseUrl);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
  });

  async function runScenario() {
    const result = await runSmokeTests({
      providers: ['salesforce'],
      projectId: `proj_${++projects}`,
      accessToken: 'test-platform-token',
    });
    return result.outcomes[0]!;
  }

  const stepByName = (outcome: Awaited<ReturnType<typeof runScenario>>, name: string) =>
    outcome.steps.find(step => step.name === name);

  const contactDeletes = () =>
    requests.filter(
      request =>
        request.method === 'DELETE' && request.target.split('?')[0] === '/services/data/v63.0/composite/sobjects',
    );

  it('passes end to end and deletes every record it created', async () => {
    const outcome = await runScenario();

    expect(outcome.steps.filter(step => step.status !== 'pass')).toEqual([]);
    expect(outcome.status).toBe('pass');

    // The composite graph mutates the scenario-owned account via PATCH rather
    // than re-reading it.
    const graphRequest = requests.find(request => request.target.startsWith('/services/data/v66.0/composite/graph'));
    expect(graphRequest).toBeDefined();
    const graphBody = JSON.parse(graphRequest!.body) as {
      graphs: Array<{ compositeRequest: Array<{ method: string; url: string; body?: { Description?: string } }> }>;
    };
    expect(graphBody.graphs[0]!.compositeRequest).toEqual([
      expect.objectContaining({
        method: 'PATCH',
        url: `/services/data/v66.0/sobjects/Account/${ACCOUNT_ID}`,
        body: expect.objectContaining({ Description: expect.stringContaining('mastra-smoke') }),
      }),
    ]);

    // Cleanup deleted both contacts and the account.
    const deletes = contactDeletes();
    expect(deletes).toHaveLength(1);
    const deleteQuery = new URL(`http://sf${deletes[0]!.target}`).searchParams;
    for (const id of CONTACT_IDS) expect(deleteQuery.get('ids')).toContain(id);
    expect(requests).toContainEqual(
      expect.objectContaining({ method: 'DELETE', target: `/services/data/v63.0/sobjects/Account/${ACCOUNT_ID}` }),
    );
  });

  it('fails composite and collection steps when per-item bodies report failures inside HTTP 200', async () => {
    failureMode = 'per-item';

    const outcome = await runScenario();

    expect(outcome.status).toBe('fail');
    expect(stepByName(outcome, 'composite request')).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('404'),
    });
    expect(stepByName(outcome, 'composite batch request')).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('hasErrors=true'),
    });
    expect(stepByName(outcome, 'composite graph request')).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('unsuccessful graph'),
    });
    expect(stepByName(outcome, 'update contact collection')).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining(CONTACT_IDS[1]),
    });
    expect(stepByName(outcome, 'upsert contact collection by id')).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining(CONTACT_IDS[1]),
    });

    // Per-item failures never block cleanup.
    expect(stepByName(outcome, 'delete contact collection')).toMatchObject({ status: 'pass' });
    expect(stepByName(outcome, 'delete account')).toMatchObject({ status: 'pass' });
  });

  it('still cleans up both contacts and the account after an intermediate vendor 500', async () => {
    failureMode = 'update-collection-500';

    const outcome = await runScenario();

    expect(outcome.status).toBe('fail');
    expect(stepByName(outcome, 'update contact collection')).toMatchObject({ status: 'fail' });
    expect(contactDeletes()).toHaveLength(1);
    expect(stepByName(outcome, 'delete contact collection')).toMatchObject({ status: 'pass' });
    expect(requests).toContainEqual(
      expect.objectContaining({ method: 'DELETE', target: `/services/data/v63.0/sobjects/Account/${ACCOUNT_ID}` }),
    );
    expect(stepByName(outcome, 'delete account')).toMatchObject({ status: 'pass' });
  });

  it('fails cleanup and logs the leaked ids when the delete returns no per-record results', async () => {
    failureMode = 'empty-delete';

    const outcome = await runScenario();

    expect(outcome.status).toBe('fail');
    const cleanup = stepByName(outcome, 'delete contact collection');
    expect(cleanup).toMatchObject({ status: 'fail' });
    for (const id of CONTACT_IDS) expect(cleanup!.detail).toContain(id);
    expect(errors.some(error => error.includes('possibly leaked') && CONTACT_IDS.every(id => error.includes(id)))).toBe(
      true,
    );
  });
});
