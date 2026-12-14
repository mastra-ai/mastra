import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { RequestContext } from '@mastra/core/request-context';
import { isValidationError } from '@mastra/core/tools';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { MastraConnectError } from '../errors.js';
import { tools } from '../tools.js';

// The QuickBooks tools run through the public `tools()` resolver against a
// real HTTP server standing in for the Mastra platform, so each test sees the
// exact request that would reach QuickBooks Online through the proxy. The
// realm (company) id lives in the connection configuration, never in inputs.

interface ResolvedTool {
  execute?: (input: unknown, context: { requestContext: RequestContext }) => Promise<unknown>;
}

const REALM = '9341453989';

const connection = {
  id: 'quickbooks_test',
  integrationId: 'quickbooks',
  status: 'active',
  connectedByUserId: 'user_1',
  connectedAt: '2026-01-01T00:00:00Z',
  createdAt: '2026-01-01T00:00:00Z',
  accountLabel: 'test',
  displayName: null,
  resourceId: null,
};

const integration = {
  id: 'quickbooks',
  provider: 'quickbooks',
  displayName: 'QuickBooks',
  logoUrl: '',
  authType: 'OAUTH2',
  authFields: [],
  capabilities: { proxy: true, webhooks: false, mcp: false },
  surfaces: ['tools'],
  comingSoon: false,
  minConnectVersion: null,
};

const PROXY_PREFIX = `/v2/connections/${connection.id}/proxy`;

interface RecordedRequest {
  method: string | undefined;
  path: string;
  query: Record<string, string>;
  contentType?: string;
  body?: Record<string, unknown>;
}

const metaData = { CreateTime: '2026-01-01T00:00:00-08:00', LastUpdatedTime: '2026-01-02T00:00:00-08:00' };

/** An invoice as QuickBooks returns it from create/read, with one item line. */
function providerInvoice(overrides: Record<string, unknown> = {}) {
  return {
    Id: '129',
    SyncToken: '0',
    CustomerRef: { value: '58', name: 'Amy Lauterbach' },
    TxnDate: '2026-02-01',
    Line: [
      {
        Id: '1',
        DetailType: 'SalesItemLineDetail',
        Amount: 120,
        SalesItemLineDetail: { ItemRef: { value: '11', name: 'Consulting' }, Qty: 2, UnitPrice: 60 },
      },
    ],
    TotalAmt: 120,
    Balance: 120,
    MetaData: metaData,
    ...overrides,
  };
}

describe('QuickBooks tools', () => {
  let server: Server;
  let baseUrl: string;
  let requests: RecordedRequest[];
  let connectionConfig: Record<string, unknown>;
  let answer: (request: RecordedRequest) => { status: number; body: unknown };

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      const target = request.url ?? '/';
      const send = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(body === undefined ? '' : JSON.stringify(body));
      };
      if (target.endsWith('/connections')) return send(200, { connections: [connection] });
      if (target.endsWith('/integrations')) return send(200, { integrations: [integration] });
      if (target === `/v2/connections/${connection.id}/context`) {
        return send(200, { connection_config: connectionConfig, metadata: null });
      }
      if (!target.startsWith(PROXY_PREFIX)) return send(404, { error: `unexpected request ${target}` });
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = new URL(target.slice(PROXY_PREFIX.length), 'http://quickbooks.invalid');
      const recorded: RecordedRequest = {
        method: request.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        ...(request.headers['content-type'] && { contentType: request.headers['content-type'] }),
        ...(raw && { body: JSON.parse(raw) }),
      };
      requests.push(recorded);
      const { status, body } = answer(recorded);
      send(status, body);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.close();
    await once(server, 'close');
  });

  beforeEach(() => {
    requests = [];
    connectionConfig = { realmId: REALM };
    answer = () => ({ status: 200, body: {} });
  });

  let resolutions = 0;
  async function resolve(allowTools?: string[]) {
    return await tools({
      providers: { quickbooks: { connectionId: connection.id } },
      ...(allowTools && { allowTools }),
      projectId: `proj_${++resolutions}`,
      client: { accessToken: 'test-platform-token', baseUrl },
    })();
  }

  async function run(toolId: string, input: Record<string, unknown>) {
    const resolved = await resolve([toolId]);
    const tool = resolved[toolId] as ResolvedTool | undefined;
    if (!tool?.execute) throw new Error(`${toolId} was not resolved`);
    const result = await tool.execute(input, { requestContext: new RequestContext() });
    if (isValidationError(result)) throw new Error(`${toolId} failed validation: ${result.message}`);
    return result;
  }

  it('offers the 47 shipped tools and none of the skipped templates', async () => {
    const resolved = await resolve();
    const ids = Object.keys(resolved).sort();

    expect(ids).toHaveLength(47);
    expect(ids).toContain('quickbooks_create_invoice');
    expect(ids).toContain('quickbooks_query_entities');
    // Templates the generator skipped (unsupported runtime imports) must not surface.
    expect(ids).not.toContain('quickbooks_create_estimate');
    expect(ids).not.toContain('quickbooks_list_bills');
    expect(ids).not.toContain('quickbooks_update_customer');
    // No delete tools exist in the upstream template set.
    expect(ids.filter(id => id.includes('delete'))).toEqual([]);
  });

  describe('invoicing workflow', () => {
    it('creates a customer, invoices them, and updates the invoice with its fresh SyncToken', async () => {
      // 1. Create the customer the invoice will bill.
      answer = request => ({
        status: 200,
        body: { Customer: { Id: '58', SyncToken: '0', MetaData: metaData, ...(request.body as object) } },
      });
      const customer = (await run('quickbooks_create_customer', {
        DisplayName: 'Amy Lauterbach',
        PrimaryEmailAddr: { Address: 'amy@example.com' },
      })) as { id: string; displayName: string; email?: string };

      expect(requests[0]).toMatchObject({
        method: 'POST',
        path: `/v3/company/${REALM}/customer`,
        body: { DisplayName: 'Amy Lauterbach', PrimaryEmailAddr: { Address: 'amy@example.com' } },
      });
      expect(customer).toMatchObject({ id: '58', displayName: 'Amy Lauterbach', email: 'amy@example.com' });

      // 2. Invoice the customer for two hours of consulting.
      answer = () => ({ status: 200, body: { Invoice: providerInvoice() } });
      const invoice = (await run('quickbooks_create_invoice', {
        customerRef: { value: customer.id },
        txnDate: '2026-02-01',
        line: [
          {
            detailType: 'SalesItemLineDetail',
            amount: 120,
            salesItemLineDetail: { itemRef: { value: '11' }, qty: 2, unitPrice: 60 },
          },
        ],
      })) as { id: string; customerId: string; totalAmount: number; lineItems: Array<{ itemId: string }> };

      expect(requests[1]).toMatchObject({
        method: 'POST',
        path: `/v3/company/${REALM}/invoice`,
        // The template's explicit header and the client's serializer both set
        // Content-Type, so the wire value can be doubled ("json, json").
        contentType: expect.stringContaining('application/json'),
        body: {
          CustomerRef: { value: '58' },
          TxnDate: '2026-02-01',
          Line: [
            {
              DetailType: 'SalesItemLineDetail',
              Amount: 120,
              SalesItemLineDetail: { ItemRef: { value: '11' }, Qty: 2, UnitPrice: 60 },
            },
          ],
        },
      });
      expect(invoice).toMatchObject({ id: '129', customerId: '58', totalAmount: 120, lineItems: [{ itemId: '11' }] });

      // 3. Read the invoice back to learn its current SyncToken.
      answer = () => ({ status: 200, body: { Invoice: providerInvoice({ SyncToken: '3' }) } });
      const read = (await run('quickbooks_get_invoice', { id: invoice.id })) as { syncToken?: string };

      expect(requests[2]).toMatchObject({ method: 'GET', path: `/v3/company/${REALM}/invoice/129` });
      expect(read.syncToken).toBe('3');

      // 4. Sparse-update the invoice with that SyncToken.
      answer = () => ({
        status: 200,
        body: { Invoice: { Id: '129', SyncToken: '4', MetaData: metaData, PrivateNote: 'tagged' } },
      });
      const updated = (await run('quickbooks_update_invoice', {
        Id: invoice.id,
        SyncToken: '3',
        PrivateNote: 'tagged',
      })) as { syncToken: string };

      expect(requests[3]).toMatchObject({
        method: 'POST',
        path: `/v3/company/${REALM}/invoice`,
        body: { Id: '129', SyncToken: '3', sparse: true, PrivateNote: 'tagged' },
      });
      expect(updated.syncToken).toBe('4');
    });

    it('refuses an invoice line missing its amount before calling QuickBooks', async () => {
      await expect(
        run('quickbooks_create_invoice', {
          customerRef: { value: '58' },
          txnDate: '2026-02-01',
          line: [{ detailType: 'SalesItemLineDetail', salesItemLineDetail: { itemRef: { value: '11' } } }],
        }),
      ).rejects.toThrow(/failed validation/);
      expect(requests).toEqual([]);
    });

    it('rejects a QuickBooks invoice response missing required fields instead of fabricating output', async () => {
      answer = () => ({ status: 200, body: { Invoice: { Id: '129' } } });

      await expect(
        run('quickbooks_create_invoice', {
          customerRef: { value: '58' },
          txnDate: '2026-02-01',
          line: [{ detailType: 'SalesItemLineDetail', amount: 120, salesItemLineDetail: { itemRef: { value: '11' } } }],
        }),
      ).rejects.toThrow(/TotalAmt|CustomerRef/);
    });

    it('keeps an invoice id inside the company path even when it contains separators', async () => {
      answer = () => ({ status: 200, body: { Invoice: providerInvoice() } });

      await run('quickbooks_get_invoice', { id: 'abc/../129' });

      expect(requests[0]!.path).toBe(`/v3/company/${REALM}/invoice/abc%2F..%2F129`);
    });
  });

  describe('connection configuration', () => {
    it('asks for reauthentication when the connection has no realmId, before any QuickBooks call', async () => {
      connectionConfig = {};

      await expect(run('quickbooks_list_customers', {})).rejects.toThrow(/realmId.*reauthenticate/i);
      expect(requests).toEqual([]);
    });
  });

  describe('pagination', () => {
    const queryCustomer = (count: number, from = 1) => ({
      status: 200,
      body: {
        QueryResponse: {
          Customer: Array.from({ length: count }, (_, i) => ({ Id: String(from + i), DisplayName: `c${from + i}` })),
          startPosition: from,
          maxResults: count,
        },
      },
    });

    it('pages customers with STARTPOSITION cursors until a short page', async () => {
      answer = () => queryCustomer(100);
      const first = (await run('quickbooks_list_customers', {})) as { items: unknown[]; next_cursor?: string };

      expect(requests[0]).toMatchObject({
        path: `/v3/company/${REALM}/query`,
        query: { query: 'SELECT * FROM Customer STARTPOSITION 1 MAXRESULTS 100' },
      });
      expect(first.items).toHaveLength(100);
      expect(first.next_cursor).toBe('101');

      answer = () => queryCustomer(1, 101);
      const second = (await run('quickbooks_list_customers', { cursor: first.next_cursor })) as {
        items: unknown[];
        next_cursor?: string;
      };

      expect(requests[1]!.query.query).toBe('SELECT * FROM Customer STARTPOSITION 101 MAXRESULTS 100');
      expect(second.items).toHaveLength(1);
      expect(second.next_cursor).toBeUndefined();
    });

    it('refuses a non-numeric cursor before calling QuickBooks', async () => {
      await expect(run('quickbooks_list_customers', { cursor: 'not-a-cursor' })).rejects.toThrow(/positive integer/);
      expect(requests).toEqual([]);
    });
  });

  describe('raw queries', () => {
    it('appends pagination to the query and reports more pages only when the page is full', async () => {
      answer = () => ({
        status: 200,
        body: { QueryResponse: { Customer: [{ Id: '1' }, { Id: '2' }], startPosition: 1, maxResults: 2 } },
      });
      const full = (await run('quickbooks_query_entities', {
        query: 'SELECT * FROM Customer',
        max_results: 2,
      })) as { records: unknown[]; has_more: boolean };

      expect(requests[0]).toMatchObject({
        method: 'GET',
        path: `/v3/company/${REALM}/query`,
        query: { query: 'SELECT * FROM Customer STARTPOSITION 1 MAXRESULTS 2' },
      });
      expect(full.records).toHaveLength(2);
      expect(full.has_more).toBe(true);

      answer = () => ({
        status: 200,
        body: { QueryResponse: { Customer: [{ Id: '3' }], startPosition: 3, maxResults: 2 } },
      });
      const short = (await run('quickbooks_query_entities', {
        query: 'SELECT * FROM Customer',
        start_position: 3,
        max_results: 2,
      })) as { has_more: boolean };

      expect(short.has_more).toBe(false);
    });
  });

  describe('vendor failures', () => {
    it('surfaces a QuickBooks Fault with its HTTP status', async () => {
      answer = () => ({
        status: 400,
        body: {
          Fault: {
            Error: [{ Message: 'Invalid Reference Id', Detail: 'CustomerRef has no value', code: '2500' }],
            type: 'ValidationFault',
          },
        },
      });

      const error = await run('quickbooks_get_customer', { id: '999999' }).then(
        () => {
          throw new Error('expected the tool to fail');
        },
        caught => caught as MastraConnectError,
      );

      expect(error).toBeInstanceOf(MastraConnectError);
      expect(error.status).toBe(400);
      expect(error.response?.status).toBe(400);
    });
  });

  describe('send_invoice', () => {
    it('sends through QuickBooks delivery settings and only overrides the recipient when asked', async () => {
      answer = () => ({ status: 200, body: { Invoice: { Id: '129' } } });

      const sent = (await run('quickbooks_send_invoice', { invoiceId: '129' })) as { success: boolean };
      expect(requests[0]).toMatchObject({ method: 'POST', path: `/v3/company/${REALM}/invoice/129/send`, query: {} });
      expect(sent.success).toBe(true);

      await run('quickbooks_send_invoice', { invoiceId: '129', emailTo: 'billing@example.com' });
      expect(requests[1]!.query).toEqual({ sendTo: 'billing@example.com' });
    });
  });

  describe('connections without a realmId', () => {
    // The upstream templates for these two tools shipped a "test mode" fallback
    // that silently targeted a hardcoded QuickBooks company when realmId was
    // missing. We removed it; a connection without a realmId must always fail
    // before any request reaches QuickBooks.
    it.each(['quickbooks_update_account', 'quickbooks_update_deposit'])(
      '%s refuses to guess a company id when the connection has no realmId',
      async toolId => {
        connectionConfig = {};

        await expect(run(toolId, { Id: '1', SyncToken: '0', id: '1', syncToken: '0' })).rejects.toThrow(/realmId/);
        // Nothing may hit the proxy — especially not a request for someone else's company.
        expect(requests).toEqual([]);
      },
    );
  });
});
