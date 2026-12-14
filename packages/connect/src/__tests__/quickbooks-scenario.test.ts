import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { runSmokeTests } from '../../scripts/smoke-test/runner.js';

// The QuickBooks smoke scenario runs against a real HTTP server standing in
// for the Mastra platform. QuickBooks writes change a company's books and the
// template set ships no delete tools, so these check that the scenario never
// even sends a create payload unless MASTRA_SMOKE_QUICKBOOKS_ALLOW_WRITES
// says the connection is a disposable sandbox (creates are reported as
// skips), that a rejection-only probe which unexpectedly succeeds fails the
// step and logs result identifiers for manual cleanup instead of passing
// silently, that the gated lifecycle cleans up what the toolset can and
// reports what it must leave behind, and that no run ever asks QuickBooks to
// email an invoice to a real recipient.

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

const REALM = '9341453989';
const PROXY_PREFIX = `/v2/connections/${connection.id}/proxy`;

const metaData = { CreateTime: '2026-01-01T00:00:00-08:00', LastUpdatedTime: '2026-01-02T00:00:00-08:00' };

const salesLine = [
  {
    Id: '1',
    Amount: 1,
    DetailType: 'SalesItemLineDetail',
    SalesItemLineDetail: { ItemRef: { value: '11', name: 'Consulting' }, Qty: 1, UnitPrice: 1 },
  },
];
const expenseLine = [
  {
    Id: '1',
    Amount: 1,
    DetailType: 'AccountBasedExpenseLineDetail',
    AccountBasedExpenseLineDetail: { AccountRef: { value: '60', name: 'Office Expenses' } },
  },
];

/** One canonical record per entity, shaped like QuickBooks sends them. */
const canonical: Record<string, (id: string) => Record<string, unknown>> = {
  account: id => ({
    Id: id,
    Name: `Account ${id}`,
    FullyQualifiedName: `Account ${id}`,
    AccountType: 'Bank',
    AccountSubType: 'Checking',
    Classification: 'Asset',
    Active: true,
    SyncToken: '0',
    CurrentBalance: 0,
    CurrentBalanceWithSubAccounts: 0,
    MetaData: metaData,
  }),
  customer: id => ({
    Id: id,
    SyncToken: '0',
    DisplayName: `Customer ${id}`,
    Active: true,
    Balance: 0,
    MetaData: metaData,
  }),
  vendor: id => ({ Id: id, SyncToken: '0', DisplayName: `Vendor ${id}`, Active: true, Balance: 0, MetaData: metaData }),
  item: id => ({
    Id: id,
    SyncToken: '0',
    Name: `Item ${id}`,
    Type: 'Service',
    Active: true,
    UnitPrice: 1,
    IncomeAccountRef: { value: '30', name: 'Sales' },
    MetaData: metaData,
  }),
  invoice: id => ({
    Id: id,
    SyncToken: '0',
    CustomerRef: { value: '201', name: 'Customer 201' },
    TxnDate: '2026-02-01',
    Line: salesLine,
    TotalAmt: 1,
    Balance: 1,
    MetaData: metaData,
  }),
  estimate: id => ({
    Id: id,
    SyncToken: '0',
    CustomerRef: { value: '201', name: 'Customer 201' },
    TxnDate: '2026-02-01',
    TxnStatus: 'Pending',
    Line: salesLine,
    TotalAmt: 1,
    MetaData: metaData,
  }),
  creditmemo: id => ({
    Id: id,
    SyncToken: '0',
    CustomerRef: { value: '201', name: 'Customer 201' },
    TxnDate: '2026-02-01',
    Line: salesLine,
    TotalAmt: 1,
    Balance: 1,
    RemainingCredit: 1,
    MetaData: metaData,
  }),
  journalentry: id => ({
    Id: id,
    SyncToken: '0',
    TxnDate: '2026-02-01',
    TotalAmt: 1,
    MetaData: metaData,
    Line: [
      {
        Id: '0',
        Amount: 1,
        DetailType: 'JournalEntryLineDetail',
        JournalEntryLineDetail: { PostingType: 'Debit', AccountRef: { value: '30', name: 'Bank' } },
      },
      {
        Id: '1',
        Amount: 1,
        DetailType: 'JournalEntryLineDetail',
        JournalEntryLineDetail: { PostingType: 'Credit', AccountRef: { value: '60', name: 'Sales' } },
      },
    ],
  }),
  deposit: id => ({
    Id: id,
    SyncToken: '0',
    TxnDate: '2026-02-01',
    TotalAmt: 1,
    MetaData: metaData,
    DepositToAccountRef: { value: '30', name: 'Checking' },
    Line: [
      {
        Id: '1',
        Amount: 1,
        DetailType: 'DepositLineDetail',
        DepositLineDetail: { AccountRef: { value: '60', name: 'Sales' } },
      },
    ],
  }),
  payment: id => ({
    Id: id,
    SyncToken: '0',
    CustomerRef: { value: '201', name: 'Customer 201' },
    TotalAmt: 1,
    UnappliedAmt: 1,
    TxnDate: '2026-02-01',
    MetaData: metaData,
  }),
  bill: id => ({
    Id: id,
    SyncToken: '0',
    VendorRef: { value: '301', name: 'Vendor 301' },
    APAccountRef: { value: '33', name: 'Accounts Payable' },
    TxnDate: '2026-02-01',
    DueDate: '2026-03-01',
    TotalAmt: 1,
    Balance: 1,
    Line: expenseLine,
    MetaData: metaData,
  }),
  purchaseorder: id => ({
    Id: id,
    SyncToken: '0',
    VendorRef: { value: '301', name: 'Vendor 301' },
    POStatus: 'Open',
    TxnDate: '2026-02-01',
    TotalAmt: 1,
    Line: expenseLine,
    MetaData: metaData,
  }),
};

/** QueryResponse key and the fixed id of the one pre-existing record per entity. */
const queryEntities: Record<string, { key: string; id: string }> = {
  account: { key: 'Account', id: '30' },
  customer: { key: 'Customer', id: '201' },
  vendor: { key: 'Vendor', id: '301' },
  item: { key: 'Item', id: '11' },
  invoice: { key: 'Invoice', id: '401' },
  estimate: { key: 'Estimate', id: '501' },
  creditmemo: { key: 'CreditMemo', id: '601' },
  journalentry: { key: 'JournalEntry', id: '701' },
  deposit: { key: 'Deposit', id: '801' },
  payment: { key: 'Payment', id: '901' },
  purchaseorder: { key: 'PurchaseOrder', id: '1001' },
  bill: { key: 'Bill', id: '1101' },
};

const FROM_ENTITY: Record<string, string> = Object.fromEntries(
  Object.entries(queryEntities).map(([entity, { key }]) => [key.toLowerCase(), entity]),
);

const fault = {
  Fault: { Error: [{ Message: 'Invalid Reference Id', Detail: 'Something you sent does not exist', code: '2500' }] },
};

type Answer = { status: number; body?: unknown };

const isSynthetic = (value: string) => value.includes('-missing');
/** QuickBooks rejects names containing its parent:child separator. */
const hasIllegalName = (body: Record<string, unknown>) =>
  ['Name', 'DisplayName'].some(key => typeof body[key] === 'string' && (body[key] as string).includes(':'));

describe('QuickBooks smoke scenario', () => {
  let server: Server;
  let baseUrl: string;
  let requests: Array<{ method: string | undefined; path: string; query: Record<string, string>; body?: any }>;
  let acceptedCreates: Array<{ entity: string; body: Record<string, unknown> }>;
  let failInvoiceUpdate: boolean;
  let acceptSyntheticSend: boolean;
  let warnings: string[];
  let errors: string[];
  let nextId: number;
  let projects = 0;

  function answer(request: {
    method?: string;
    path: string;
    query: Record<string, string>;
    body?: any;
    rawBody?: string;
  }): Answer {
    const match = request.path.match(new RegExp(`^/v3/company/${REALM}/([a-z]+)(?:/([^/]+))?(?:/(send))?$`));
    if (!match) return { status: 404, body: { error: `unexpected ${request.path}` } };
    const [, entity, id, send] = match;

    if (entity === 'query') {
      // Most list tools pass the query as a parameter; some post it as text.
      const query = request.query.query ?? request.rawBody ?? '';
      const from = /FROM\s+(\w+)/i.exec(query)?.[1]?.toLowerCase() ?? '';
      const target = FROM_ENTITY[from];
      if (!target) return { status: 400, body: fault };
      if (target === 'account') {
        // The gated lifecycle needs an Income and an Expense account.
        const accounts = [
          canonical.account!('30'),
          { ...canonical.account!('31'), AccountType: 'Income', Classification: 'Revenue' },
          { ...canonical.account!('60'), AccountType: 'Expense', Classification: 'Expense' },
        ];
        return { status: 200, body: { QueryResponse: { Account: accounts, startPosition: 1, maxResults: 3 } } };
      }
      const { key, id: fixedId } = queryEntities[target]!;
      const where = /WHERE\s+Id\s*=\s*'([^']+)'/i.exec(query)?.[1];
      const record = canonical[target]!(where ?? fixedId);
      return { status: 200, body: { QueryResponse: { [key]: [record], startPosition: 1, maxResults: 1 } } };
    }

    if (send === 'send' || request.path.endsWith('/send')) {
      const invoiceId = request.path.split('/').at(-2)!;
      if (isSynthetic(decodeURIComponent(invoiceId)) && !acceptSyntheticSend) return { status: 400, body: fault };
      return { status: 200, body: { Invoice: canonical.invoice!(decodeURIComponent(invoiceId)) } };
    }

    const build = canonical[entity];
    const wrapper = queryEntities[entity]?.key;
    if (!build || !wrapper) return { status: 404, body: { error: `unexpected entity ${entity}` } };

    if (request.method === 'GET') {
      const recordId = decodeURIComponent(id ?? '');
      if (isSynthetic(recordId)) return { status: 400, body: fault };
      return { status: 200, body: { [wrapper]: build(recordId) } };
    }

    const body = (request.body ?? {}) as Record<string, unknown>;
    if (JSON.stringify(body).includes('-missing') || hasIllegalName(body)) {
      return { status: 400, body: fault };
    }
    // QuickBooks assigns an Id to every transaction line it accepts.
    const echo: Record<string, unknown> = { ...body };
    if (Array.isArray(echo.Line)) {
      echo.Line = echo.Line.map((line, index) => ({ Id: String(index + 1), ...(line as object) }));
    }
    if (typeof body.Id === 'string') {
      // Full or sparse update of an existing record.
      if (failInvoiceUpdate && entity === 'invoice') return { status: 400, body: fault };
      const merged = { ...build(body.Id), ...echo, SyncToken: String(Number(body.SyncToken ?? '0') + 1) };
      return { status: 200, body: { [wrapper]: merged } };
    }
    const createdId = String(++nextId);
    acceptedCreates.push({ entity, body });
    return { status: 200, body: { [wrapper]: { ...build(createdId), ...echo, Id: createdId, SyncToken: '0' } } };
  }

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      const target = request.url ?? '/';
      const send = ({ status, body }: Answer) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(body === undefined ? '' : JSON.stringify(body));
      };
      if (target.endsWith('/connections')) return send({ status: 200, body: { connections: [connection] } });
      if (target.endsWith('/integrations')) return send({ status: 200, body: { integrations: [integration] } });
      if (target === `/v2/connections/${connection.id}/context`) {
        return send({ status: 200, body: { connection_config: { realmId: REALM }, metadata: null } });
      }
      if (!target.startsWith(PROXY_PREFIX)) return send({ status: 404, body: { error: `unexpected ${target}` } });
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsedBody: unknown;
      try {
        parsedBody = raw ? JSON.parse(raw) : undefined;
      } catch {
        parsedBody = undefined; // e.g. the query endpoint posts raw text
      }
      const url = new URL(target.slice(PROXY_PREFIX.length), 'http://quickbooks.invalid');
      const recorded = {
        method: request.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        ...(raw && { rawBody: raw }),
        ...(parsedBody !== undefined && { body: parsedBody }),
      };
      requests.push(recorded);
      send(answer(recorded));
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
    acceptedCreates = [];
    warnings = [];
    errors = [];
    failInvoiceUpdate = false;
    acceptSyntheticSend = false;
    nextId = 5000;
    vi.stubEnv('MASTRA_INTEGRATIONS_API_URL', baseUrl);
    vi.stubEnv('MASTRA_SMOKE_QUICKBOOKS_ALLOW_WRITES', undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    });
  });

  async function runScenario() {
    const result = await runSmokeTests({
      providers: ['quickbooks'],
      projectId: `proj_${++projects}`,
      accessToken: 'test-platform-token',
    });
    return result.outcomes[0]!;
  }

  const sendRequests = () => requests.filter(request => request.path.endsWith('/send'));

  it('never sends a create payload unless the account is declared a disposable sandbox', async () => {
    const outcome = await runScenario();

    expect(acceptedCreates).toEqual([]);
    expect(outcome.steps.filter(step => step.status === 'fail')).toEqual([]);

    // No create request leaves the runner at all: every entity POST is an
    // update probe carrying a synthetic Id, never a create body (no Id).
    const entityPosts = requests.filter(
      r =>
        r.method === 'POST' &&
        r.path.startsWith(`/v3/company/${REALM}/`) &&
        !r.path.endsWith('/query') &&
        !r.path.endsWith('/send'),
    );
    expect(entityPosts.length).toBeGreaterThan(0);
    expect(entityPosts.filter(r => typeof r.body?.Id !== 'string')).toEqual([]);
    for (const post of entityPosts) {
      expect(post.body.Id).toContain('-missing');
    }

    // Every create tool is reported as a skip naming the sandbox opt-in.
    const createSteps = outcome.steps.filter(step => step.toolId?.startsWith('quickbooks_create_'));
    expect(createSteps).toHaveLength(11);
    for (const step of createSteps) {
      expect(step.status).toBe('skip');
      expect(step.detail).toContain('MASTRA_SMOKE_QUICKBOOKS_ALLOW_WRITES');
    }
    expect(warnings.some(warning => warning.includes('MASTRA_SMOKE_QUICKBOOKS_ALLOW_WRITES'))).toBe(true);
  });

  it('never asks QuickBooks to email an invoice to anyone', async () => {
    await runScenario();

    const sends = sendRequests();
    expect(sends).toHaveLength(1);
    expect(decodeURIComponent(sends[0]!.path)).toContain('-missing');
    expect(sends[0]!.query).not.toHaveProperty('sendTo');
  });

  it('runs the tagged lifecycle and cleans up what the toolset can when writes are allowed', async () => {
    vi.stubEnv('MASTRA_SMOKE_QUICKBOOKS_ALLOW_WRITES', '1');

    const outcome = await runScenario();

    expect(outcome.steps.filter(step => step.status === 'fail')).toEqual([]);
    expect(acceptedCreates.map(create => create.entity).sort()).toEqual([
      'account',
      'bill',
      'creditmemo',
      'customer',
      'deposit',
      'invoice',
      'item',
      'journalentry',
      'payment',
      'purchaseorder',
      'vendor',
    ]);
    // Every created record is runId-tagged. The invoice create input has no
    // note field, so the invoice is tagged by the update that follows it.
    for (const { entity, body } of acceptedCreates) {
      if (entity === 'invoice') continue;
      expect(JSON.stringify(body)).toContain('mastra-smoke-');
    }
    const invoiceTagUpdates = requests.filter(
      r => r.path.endsWith('/invoice') && typeof r.body?.PrivateNote === 'string',
    );
    expect(invoiceTagUpdates.map(r => r.body.PrivateNote)).toContainEqual(expect.stringContaining('mastra-smoke-'));
    // The customer gets no email address: nothing in the sandbox can be mailed.
    const customer = acceptedCreates.find(create => create.entity === 'customer')!;
    expect(customer.body).not.toHaveProperty('PrimaryEmailAddr');

    // Cleanup: item and account deactivated, purchase order closed.
    const updates = requests.filter(r => r.method === 'POST' && typeof r.body?.Id === 'string');
    expect(updates.filter(r => r.path.endsWith('/item')).map(r => r.body.Active)).toContain(false);
    expect(updates.filter(r => r.path.endsWith('/account')).map(r => r.body.Active)).toContain(false);
    expect(updates.filter(r => r.path.endsWith('/purchaseorder')).map(r => r.body.PurchaseOrderStatus)).toContain(
      'Closed',
    );

    // What cannot be deleted is reported as a documented skip and logged.
    expect(outcome.steps).toContainEqual(expect.objectContaining({ name: 'delete invoice', status: 'skip' }));
    expect(errors.some(error => error.includes('no delete tools') && error.includes('invoice'))).toBe(true);
    // Still no real invoice send.
    const sends = sendRequests();
    expect(sends).toHaveLength(1);
    expect(decodeURIComponent(sends[0]!.path)).toContain('-missing');
  });

  it('fails the probe and logs identifiers for manual cleanup when QuickBooks unexpectedly accepts it', async () => {
    vi.stubEnv('MASTRA_SMOKE_QUICKBOOKS_ALLOW_WRITES', '1');
    acceptSyntheticSend = true;

    const outcome = await runScenario();

    // The send probe expected a rejection; acceptance is a failure, never a
    // silent pass, and the result's identifiers are logged for cleanup.
    const sendStep = outcome.steps.find(step => step.toolId === 'quickbooks_send_invoice');
    expect(sendStep).toMatchObject({ status: 'fail', detail: expect.stringContaining('unexpected success') });
    expect(sendStep!.detail).toContain('invoiceId=');
    expect(
      errors.some(
        error =>
          error.includes('unexpected success') &&
          error.includes('quickbooks_send_invoice') &&
          error.includes('manual cleanup') &&
          error.includes('invoiceId='),
      ),
    ).toBe(true);
  });

  it('still deactivates its item and account when a mid-lifecycle update fails', async () => {
    vi.stubEnv('MASTRA_SMOKE_QUICKBOOKS_ALLOW_WRITES', '1');
    failInvoiceUpdate = true;

    const outcome = await runScenario();

    expect(outcome.steps).toContainEqual(expect.objectContaining({ name: 'update invoice', status: 'fail' }));
    const updates = requests.filter(r => r.method === 'POST' && typeof r.body?.Id === 'string');
    expect(updates.filter(r => r.path.endsWith('/item')).map(r => r.body.Active)).toContain(false);
    expect(updates.filter(r => r.path.endsWith('/account')).map(r => r.body.Active)).toContain(false);
  });
});
