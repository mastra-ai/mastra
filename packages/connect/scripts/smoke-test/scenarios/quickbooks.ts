import type { Scenario, ScenarioContext, ScenarioStep } from '../scenario.js';
import { errorMessage, makeStep, refusedByPlatform, requireTools } from '../scenario.js';

/**
 * QuickBooks Online scenario: lists every entity the toolset can read (plus a
 * raw `query_entities` query), reads one record of each kind back when the
 * company has one, and exercises every create/update endpoint.
 *
 * Writes change a company's books (customers, vendors, chart of accounts,
 * invoices, bills, payments, journal entries), and the upstream template set
 * ships NO delete tools, so records a run creates cannot be fully removed.
 * The real write lifecycle therefore only runs when
 * `MASTRA_SMOKE_QUICKBOOKS_ALLOW_WRITES=1` says the connection is a
 * disposable Intuit sandbox company. Gated, the run creates runId-tagged
 * records (vendor, customer, Bank account, Service item, invoice, credit
 * memo, journal entry, deposit, payment, bill, purchase order), sparse-updates
 * each one, then cleans up what the toolset can: it deactivates the item and
 * account and closes the purchase order; every transaction it cannot delete is
 * logged as a leak and recorded as a documented skip (a permanent tooling
 * gap, not a scenario bug).
 *
 * Ungated, no create payload is ever sent: QuickBooks keeps every accepted
 * record forever, so a create that slipped past a "QuickBooks will reject
 * this" assumption would leak an undeletable financial object. Each create
 * tool is instead recorded as a logged skip naming the opt-in. Update and
 * send tools are still probed, but only against a synthetic non-numeric id no
 * company can contain — QuickBooks answers 400, which still proves routing,
 * auth, serialization, and response handling. Probes are rejection-only: a
 * probe that unexpectedly succeeds FAILS its step and logs every identifier
 * in the result for manual cleanup, never a silent pass.
 *
 * `send_invoice` emails a real customer, so it is ALWAYS probed with the
 * synthetic id and no `emailTo` — the smoke test never sends mail. The gated
 * customer is created without an email address for the same reason. Estimates
 * have no create tool (skipped template), so `update_estimate` is always a
 * probe and `get_estimate` reads an existing estimate when the company has
 * one.
 */

const QUICKBOOKS_TOOLS = [
  'quickbooks_create_account',
  'quickbooks_create_bill',
  'quickbooks_create_credit_memo',
  'quickbooks_create_customer',
  'quickbooks_create_deposit',
  'quickbooks_create_invoice',
  'quickbooks_create_item',
  'quickbooks_create_journal_entry',
  'quickbooks_create_payment',
  'quickbooks_create_purchase_order',
  'quickbooks_create_vendor',
  'quickbooks_get_account',
  'quickbooks_get_bill',
  'quickbooks_get_credit_memo',
  'quickbooks_get_customer',
  'quickbooks_get_deposit',
  'quickbooks_get_estimate',
  'quickbooks_get_invoice',
  'quickbooks_get_item',
  'quickbooks_get_journal_entry',
  'quickbooks_get_payment',
  'quickbooks_get_purchase_order',
  'quickbooks_get_vendor',
  'quickbooks_list_accounts',
  'quickbooks_list_credit_memos',
  'quickbooks_list_customers',
  'quickbooks_list_deposits',
  'quickbooks_list_estimates',
  'quickbooks_list_invoices',
  'quickbooks_list_items',
  'quickbooks_list_journal_entries',
  'quickbooks_list_payments',
  'quickbooks_list_purchase_orders',
  'quickbooks_list_vendors',
  'quickbooks_query_entities',
  'quickbooks_send_invoice',
  'quickbooks_update_account',
  'quickbooks_update_bill',
  'quickbooks_update_credit_memo',
  'quickbooks_update_deposit',
  'quickbooks_update_estimate',
  'quickbooks_update_invoice',
  'quickbooks_update_item',
  'quickbooks_update_journal_entry',
  'quickbooks_update_payment',
  'quickbooks_update_purchase_order',
  'quickbooks_update_vendor',
] as const;

async function step(
  steps: ScenarioStep[],
  name: string,
  toolId: string,
  run: () => Promise<string | void>,
): Promise<boolean> {
  try {
    const detail = await run();
    steps.push(makeStep(name, toolId, 'pass', detail ?? undefined));
    return true;
  } catch (error) {
    steps.push(makeStep(name, toolId, 'fail', errorMessage(error)));
    return false;
  }
}

/** Errors the live API returns for a nonexistent resource or invalid payload. */
const ACCEPTABLE_REJECTION = /status=(400|404|409|422)|not found|does not exist/i;

/**
 * Collects id-like values (`id`, `Id`, `invoiceId`, `entity_id`, …) from a
 * tool result so a record created or touched by an unexpectedly accepted
 * probe can be found and cleaned up by hand.
 */
function collectResultIds(value: unknown, found: string[] = [], depth = 0): string[] {
  if (depth > 4 || found.length >= 8 || value === null || typeof value !== 'object') return found;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const idLike = /^id$/i.test(key) || /_id$/i.test(key) || /[a-z]Id$/.test(key);
    if (idLike && (typeof entry === 'string' || typeof entry === 'number')) {
      found.push(`${key}=${entry}`);
    } else if (typeof entry === 'object') {
      collectResultIds(entry, found, depth + 1);
    }
  }
  return found;
}

/**
 * Rejection-only probe: QuickBooks MUST refuse the call. The toolset ships no
 * delete tools, so a mutation that unexpectedly succeeds is a potential leak —
 * the step FAILS (never a silent pass) and every identifier in the result is
 * logged so the record can be cleaned up manually.
 */
async function probeExpectRejection(
  { call, tools, log }: ScenarioContext,
  name: string,
  toolId: string,
  input: unknown,
): Promise<ScenarioStep> {
  if (!tools[toolId]) {
    return makeStep(name, toolId, 'skip', 'tool not in project toolset');
  }
  let result: unknown;
  try {
    result = await call(toolId, input);
  } catch (error) {
    const msg = errorMessage(error);
    return ACCEPTABLE_REJECTION.test(msg) && !refusedByPlatform(msg)
      ? makeStep(name, toolId, 'pass', `expected rejection (endpoint exercised): ${msg.slice(0, 120)}`)
      : makeStep(name, toolId, 'fail', msg);
  }
  const ids = collectResultIds(result);
  const identifiers =
    ids.length > 0 ? `result identifiers for manual cleanup: ${ids.join(', ')}` : 'result carried no identifiers';
  log.error(
    `unexpected success: ${toolId} accepted a probe input QuickBooks was expected to refuse; ` +
      `a record may have been created or mutated — ${identifiers}`,
  );
  return makeStep(name, toolId, 'fail', `unexpected success (expected rejection); ${identifiers}`);
}

type EntityIds = Partial<
  Record<
    | 'account'
    | 'bill'
    | 'creditMemo'
    | 'customer'
    | 'deposit'
    | 'estimate'
    | 'invoice'
    | 'item'
    | 'journalEntry'
    | 'payment'
    | 'purchaseOrder'
    | 'vendor',
    string
  >
>;

interface AccountPick {
  income?: string;
  expense?: string;
}

/**
 * Lists every entity and remembers one existing id per kind so the read phase
 * can prefer real reads over synthetic probes, plus an Income and an Expense
 * account id the gated lifecycle needs for item, bill, deposit, and journal
 * entry lines.
 */
async function runListReads(
  { call }: ScenarioContext,
  steps: ScenarioStep[],
  listed: EntityIds,
  accounts: AccountPick,
): Promise<void> {
  await step(steps, 'list accounts', 'quickbooks_list_accounts', async () => {
    const result = await call<{
      accounts: Array<{ id: string; accountType: string; classification?: string; active?: boolean }>;
    }>('quickbooks_list_accounts', {});
    listed.account = result.accounts[0]?.id;
    const usable = result.accounts.filter(account => account.active !== false);
    accounts.income = usable.find(a => a.accountType === 'Income' || a.classification === 'Revenue')?.id;
    accounts.expense = usable.find(a => a.accountType === 'Expense' || a.classification === 'Expense')?.id;
    return `${result.accounts.length} accounts`;
  });

  const captures: Array<[keyof EntityIds, string, string]> = [
    ['customer', 'quickbooks_list_customers', 'items'],
    ['vendor', 'quickbooks_list_vendors', 'vendors'],
    ['item', 'quickbooks_list_items', 'items'],
    ['invoice', 'quickbooks_list_invoices', 'items'],
    ['estimate', 'quickbooks_list_estimates', 'estimates'],
    ['creditMemo', 'quickbooks_list_credit_memos', 'items'],
    ['deposit', 'quickbooks_list_deposits', 'deposits'],
    ['journalEntry', 'quickbooks_list_journal_entries', 'items'],
    ['payment', 'quickbooks_list_payments', 'payments'],
    ['purchaseOrder', 'quickbooks_list_purchase_orders', 'purchase_orders'],
  ];
  for (const [kind, toolId, key] of captures) {
    await step(steps, `list ${key.replace('_', ' ')}`, toolId, async () => {
      const result = (await call(toolId, {})) as Record<string, Array<{ id: string }>>;
      const records = result[key] ?? [];
      listed[kind] = records[0]?.id;
      return `${records.length} returned`;
    });
  }

  // Bills have no list tool (skipped template); the raw query endpoint both
  // proves query_entities and finds one bill to read back.
  await step(steps, 'query bills', 'quickbooks_query_entities', async () => {
    const result = await call<{ records: Array<{ Id?: string }>; has_more: boolean }>('quickbooks_query_entities', {
      query: 'SELECT * FROM Bill',
      max_results: 1,
    });
    listed.bill = result.records[0]?.Id;
    return `${result.records.length} returned`;
  });
}

/** Reads one record of each kind: a created or existing id, else a probe. */
async function runGetReads(
  context: ScenarioContext,
  steps: ScenarioStep[],
  ids: EntityIds,
  syntheticId: string,
): Promise<void> {
  const { call } = context;
  const gets: Array<[keyof EntityIds, string, string]> = [
    ['account', 'quickbooks_get_account', 'id'],
    ['bill', 'quickbooks_get_bill', 'id'],
    ['creditMemo', 'quickbooks_get_credit_memo', 'creditMemoId'],
    ['customer', 'quickbooks_get_customer', 'id'],
    ['deposit', 'quickbooks_get_deposit', 'id'],
    ['estimate', 'quickbooks_get_estimate', 'id'],
    ['invoice', 'quickbooks_get_invoice', 'id'],
    ['item', 'quickbooks_get_item', 'id'],
    ['journalEntry', 'quickbooks_get_journal_entry', 'id'],
    ['payment', 'quickbooks_get_payment', 'id'],
    ['purchaseOrder', 'quickbooks_get_purchase_order', 'id'],
    ['vendor', 'quickbooks_get_vendor', 'id'],
  ];
  for (const [kind, toolId, inputKey] of gets) {
    const id = ids[kind];
    const name = `read ${kind}`;
    if (id === undefined) {
      steps.push(await probeExpectRejection(context, name, toolId, { [inputKey]: syntheticId }));
      continue;
    }
    await step(steps, name, toolId, async () => {
      const got = await call<{ id: string }>(toolId, { [inputKey]: id });
      if (got.id !== id) throw new Error(`read back ${kind} ${got.id}`);
    });
  }
}

/**
 * Ungated runs never send a create payload: QuickBooks retains every record a
 * create produces and the toolset ships no delete tools, so even a payload
 * "QuickBooks should reject" (an illegal name, a missing reference) must not
 * be sent against a company that is not a declared disposable sandbox. Each
 * create tool is recorded as a logged skip naming the opt-in instead.
 */
function skipUngatedCreates({ log }: ScenarioContext, steps: ScenarioStep[]): void {
  const creates: Array<[string, string]> = [
    ['create account', 'quickbooks_create_account'],
    ['create bill', 'quickbooks_create_bill'],
    ['create credit memo', 'quickbooks_create_credit_memo'],
    ['create customer', 'quickbooks_create_customer'],
    ['create deposit', 'quickbooks_create_deposit'],
    ['create invoice', 'quickbooks_create_invoice'],
    ['create item', 'quickbooks_create_item'],
    ['create journal entry', 'quickbooks_create_journal_entry'],
    ['create payment', 'quickbooks_create_payment'],
    ['create purchase order', 'quickbooks_create_purchase_order'],
    ['create vendor', 'quickbooks_create_vendor'],
  ];
  const detail =
    'would create a permanent financial record; set MASTRA_SMOKE_QUICKBOOKS_ALLOW_WRITES=1 against a disposable Intuit sandbox company';
  for (const [name, toolId] of creates) {
    log.warn(`skip ${toolId}: ${detail}`);
    steps.push(makeStep(name, toolId, 'skip', detail));
  }
}

/** Probes every update endpoint with a synthetic id QuickBooks must refuse. */
async function probeUpdates(context: ScenarioContext, steps: ScenarioStep[]): Promise<void> {
  const missing = `${context.runId}-missing`;
  const probes: Array<[string, string, unknown]> = [
    ['update account (missing id)', 'quickbooks_update_account', { id: missing, syncToken: '0' }],
    [
      'update bill (missing id)',
      'quickbooks_update_bill',
      { Id: missing, SyncToken: '0', PrivateNote: 'mastra-smoke' },
    ],
    ['update credit memo (missing id)', 'quickbooks_update_credit_memo', { id: missing, syncToken: '0' }],
    [
      'update deposit (missing id)',
      'quickbooks_update_deposit',
      { Id: missing, SyncToken: '0', PrivateNote: 'mastra-smoke' },
    ],
    [
      'update estimate (missing id)',
      'quickbooks_update_estimate',
      { Id: missing, SyncToken: '0', PrivateNote: 'mastra-smoke' },
    ],
    [
      'update invoice (missing id)',
      'quickbooks_update_invoice',
      { Id: missing, SyncToken: '0', PrivateNote: 'mastra-smoke' },
    ],
    ['update item (missing id)', 'quickbooks_update_item', { Id: missing, SyncToken: '0' }],
    [
      'update journal entry (missing id)',
      'quickbooks_update_journal_entry',
      { id: missing, sync_token: '0', private_note: 'mastra-smoke' },
    ],
    [
      'update payment (missing id)',
      'quickbooks_update_payment',
      { Id: missing, SyncToken: '0', PrivateNote: 'mastra-smoke' },
    ],
    [
      'update purchase order (missing id)',
      'quickbooks_update_purchase_order',
      { Id: missing, SyncToken: '0', Memo: 'mastra-smoke' },
    ],
    [
      'update vendor (missing id)',
      'quickbooks_update_vendor',
      { Id: missing, SyncToken: '0', CompanyName: 'mastra-smoke' },
    ],
  ];
  for (const [name, toolId, input] of probes) {
    steps.push(await probeExpectRejection(context, name, toolId, input));
  }
}

/**
 * The real, opt-in write lifecycle against a disposable sandbox company.
 * Creates runId-tagged records, sparse-updates each, and cleans up what the
 * toolset can in the `finally`.
 */
async function runWriteLifecycle(
  context: ScenarioContext,
  steps: ScenarioStep[],
  created: EntityIds,
  accounts: AccountPick,
): Promise<void> {
  const { call, runId, log } = context;
  const tag = runId;
  const today = new Date().toISOString().slice(0, 10);
  const sync: Partial<Record<string, string>> = {};

  try {
    await step(steps, 'create vendor', 'quickbooks_create_vendor', async () => {
      const vendor = await call<{ id: string; syncToken: string }>('quickbooks_create_vendor', {
        displayName: `${tag} vendor`,
      });
      created.vendor = vendor.id;
      sync.vendor = vendor.syncToken;
      return vendor.id;
    });
    if (created.vendor !== undefined) {
      await step(steps, 'update vendor', 'quickbooks_update_vendor', async () => {
        await call('quickbooks_update_vendor', {
          Id: created.vendor,
          SyncToken: sync.vendor,
          CompanyName: `${tag} vendor co`,
        });
      });
    } else {
      steps.push(
        await probeExpectRejection(context, 'update vendor (missing id)', 'quickbooks_update_vendor', {
          Id: `${runId}-missing`,
          SyncToken: '0',
          CompanyName: tag,
        }),
      );
    }

    // No email address on purpose: nothing in this company may ever be mailed.
    await step(steps, 'create customer', 'quickbooks_create_customer', async () => {
      const customer = await call<{ id: string }>('quickbooks_create_customer', { DisplayName: `${tag} customer` });
      created.customer = customer.id;
      return customer.id;
    });

    await step(steps, 'create bank account', 'quickbooks_create_account', async () => {
      const account = await call<{ id: string; syncToken?: string }>('quickbooks_create_account', {
        name: `${tag} account`,
        accountType: 'Bank',
      });
      created.account = account.id;
      sync.account = account.syncToken;
      return account.id;
    });
    if (created.account !== undefined) {
      await step(steps, 'update account', 'quickbooks_update_account', async () => {
        const updated = await call<{ syncToken: string }>('quickbooks_update_account', {
          id: created.account,
          syncToken: sync.account ?? '0',
          description: `${tag} smoke-test account`,
        });
        sync.account = updated.syncToken;
      });
    }

    if (accounts.income !== undefined) {
      await step(steps, 'create service item', 'quickbooks_create_item', async () => {
        const item = await call<{ id: string; syncToken: string }>('quickbooks_create_item', {
          name: `${tag} item`,
          type: 'Service',
          unitPrice: 1,
          incomeAccountId: accounts.income,
        });
        created.item = item.id;
        sync.item = item.syncToken;
        return item.id;
      });
    } else {
      steps.push(
        makeStep('create service item', 'quickbooks_create_item', 'skip', 'company has no active Income account'),
      );
    }
    if (created.item !== undefined) {
      await step(steps, 'update item', 'quickbooks_update_item', async () => {
        const updated = await call<{ SyncToken: string }>('quickbooks_update_item', {
          Id: created.item,
          SyncToken: sync.item ?? '0',
          Description: `${tag} smoke-test item`,
        });
        sync.item = updated.SyncToken;
      });
    }

    if (created.customer !== undefined && created.item !== undefined) {
      await step(steps, 'create invoice', 'quickbooks_create_invoice', async () => {
        const invoice = await call<{ id: string }>('quickbooks_create_invoice', {
          customerRef: { value: created.customer },
          txnDate: today,
          line: [
            {
              detailType: 'SalesItemLineDetail',
              amount: 1,
              salesItemLineDetail: { itemRef: { value: created.item }, qty: 1, unitPrice: 1 },
            },
          ],
        });
        created.invoice = invoice.id;
        return invoice.id;
      });
    }
    if (created.invoice !== undefined) {
      await step(steps, 'update invoice', 'quickbooks_update_invoice', async () => {
        const read = await call<{ syncToken?: string }>('quickbooks_get_invoice', { id: created.invoice });
        await call('quickbooks_update_invoice', {
          Id: created.invoice,
          SyncToken: read.syncToken ?? '0',
          PrivateNote: `${tag} smoke-test invoice`,
        });
      });
    }

    if (created.customer !== undefined && created.item !== undefined) {
      await step(steps, 'create credit memo', 'quickbooks_create_credit_memo', async () => {
        const memo = await call<{ Id: string; SyncToken: string }>('quickbooks_create_credit_memo', {
          CustomerRef: { value: created.customer },
          Line: [
            {
              Amount: 1,
              DetailType: 'SalesItemLineDetail',
              SalesItemLineDetail: { ItemRef: { value: created.item }, Qty: 1, UnitPrice: 1 },
            },
          ],
          PrivateNote: `${tag} smoke-test credit memo`,
        });
        created.creditMemo = memo.Id;
        sync.creditMemo = memo.SyncToken;
        return memo.Id;
      });
    }
    if (created.creditMemo !== undefined) {
      await step(steps, 'update credit memo', 'quickbooks_update_credit_memo', async () => {
        await call('quickbooks_update_credit_memo', {
          id: created.creditMemo,
          syncToken: sync.creditMemo ?? '0',
          privateNote: `${tag} updated`,
        });
      });
    }

    if (created.account !== undefined && accounts.income !== undefined) {
      await step(steps, 'create journal entry', 'quickbooks_create_journal_entry', async () => {
        const entry = await call<{ id: string; sync_token: string }>('quickbooks_create_journal_entry', {
          TxnDate: today,
          PrivateNote: `${tag} smoke-test journal entry`,
          Line: [
            {
              Amount: 1,
              DetailType: 'JournalEntryLineDetail',
              JournalEntryLineDetail: { PostingType: 'Debit', AccountRef: { value: created.account } },
            },
            {
              Amount: 1,
              DetailType: 'JournalEntryLineDetail',
              JournalEntryLineDetail: { PostingType: 'Credit', AccountRef: { value: accounts.income } },
            },
          ],
        });
        created.journalEntry = entry.id;
        sync.journalEntry = entry.sync_token;
        return entry.id;
      });
    }
    if (created.journalEntry !== undefined) {
      await step(steps, 'update journal entry', 'quickbooks_update_journal_entry', async () => {
        await call('quickbooks_update_journal_entry', {
          id: created.journalEntry,
          sync_token: sync.journalEntry ?? '0',
          private_note: `${tag} updated`,
        });
      });
    }

    if (created.account !== undefined && accounts.income !== undefined) {
      await step(steps, 'create deposit', 'quickbooks_create_deposit', async () => {
        const deposit = await call<{ id: string; syncToken: string }>('quickbooks_create_deposit', {
          DepositToAccountRef: { value: created.account },
          TxnDate: today,
          PrivateNote: `${tag} smoke-test deposit`,
          Lines: [
            {
              Amount: 1,
              DetailType: 'DepositLineDetail',
              DepositLineDetail: { AccountRef: { value: accounts.income } },
            },
          ],
        });
        created.deposit = deposit.id;
        sync.deposit = deposit.syncToken;
        return deposit.id;
      });
    }
    if (created.deposit !== undefined) {
      await step(steps, 'update deposit', 'quickbooks_update_deposit', async () => {
        await call('quickbooks_update_deposit', {
          Id: created.deposit,
          SyncToken: sync.deposit ?? '0',
          PrivateNote: `${tag} updated`,
        });
      });
    }

    if (created.customer !== undefined) {
      await step(steps, 'create payment', 'quickbooks_create_payment', async () => {
        const payment = await call<{ id: string }>('quickbooks_create_payment', {
          CustomerRef: { value: created.customer },
          TotalAmt: 1,
          TxnDate: today,
          PrivateNote: `${tag} smoke-test payment`,
        });
        created.payment = payment.id;
        return payment.id;
      });
    }
    if (created.payment !== undefined) {
      await step(steps, 'update payment', 'quickbooks_update_payment', async () => {
        // The payment create and read outputs omit SyncToken; the raw query
        // endpoint is the only tool that can recover it.
        const queried = await call<{ records: Array<{ SyncToken?: string }> }>('quickbooks_query_entities', {
          query: `SELECT * FROM Payment WHERE Id = '${created.payment}'`,
          max_results: 1,
        });
        await call('quickbooks_update_payment', {
          Id: created.payment,
          SyncToken: queried.records[0]?.SyncToken ?? '0',
          PrivateNote: `${tag} updated`,
          sparse: true,
        });
      });
    }

    if (created.vendor !== undefined && accounts.expense !== undefined) {
      await step(steps, 'create bill', 'quickbooks_create_bill', async () => {
        const bill = await call<{ id: string }>('quickbooks_create_bill', {
          VendorRef: { value: created.vendor },
          TxnDate: today,
          Lines: [
            {
              DetailType: 'AccountBasedExpenseLineDetail',
              Amount: 1,
              Description: `${tag} smoke-test bill`,
              AccountBasedExpenseLineDetail: { AccountRef: { value: accounts.expense } },
            },
          ],
        });
        created.bill = bill.id;
        return bill.id;
      });
    }
    if (created.bill !== undefined) {
      await step(steps, 'update bill', 'quickbooks_update_bill', async () => {
        const read = await call<{ sync_token?: string }>('quickbooks_get_bill', { id: created.bill });
        await call('quickbooks_update_bill', {
          Id: created.bill,
          SyncToken: read.sync_token ?? '0',
          PrivateNote: `${tag} updated`,
        });
      });
    }

    if (created.vendor !== undefined && accounts.expense !== undefined) {
      await step(steps, 'create purchase order', 'quickbooks_create_purchase_order', async () => {
        const po = await call<{ id: string; syncToken: string }>('quickbooks_create_purchase_order', {
          VendorRef: { value: created.vendor },
          PrivateNote: `${tag} smoke-test purchase order`,
          Line: [
            {
              Amount: 1,
              DetailType: 'AccountBasedExpenseLineDetail',
              AccountBasedExpenseLineDetail: { AccountRef: { value: accounts.expense } },
            },
          ],
        });
        created.purchaseOrder = po.id;
        sync.purchaseOrder = po.syncToken;
        return po.id;
      });
    }
  } finally {
    // Cleanup: deactivate and close what the toolset can. QuickBooks keeps
    // financial transactions forever and the template set ships no delete
    // tools, so the rest stays in the sandbox company, visibly runId-tagged.
    if (created.purchaseOrder !== undefined) {
      await step(steps, 'close purchase order (cleanup)', 'quickbooks_update_purchase_order', async () => {
        await call('quickbooks_update_purchase_order', {
          Id: created.purchaseOrder,
          SyncToken: sync.purchaseOrder ?? '0',
          PurchaseOrderStatus: 'Closed',
        });
      });
    } else {
      steps.push(
        await probeExpectRejection(context, 'update purchase order (missing id)', 'quickbooks_update_purchase_order', {
          Id: `${runId}-missing`,
          SyncToken: '0',
          Memo: tag,
        }),
      );
    }
    if (created.item !== undefined) {
      const passed = await step(steps, 'deactivate item (cleanup)', 'quickbooks_update_item', async () => {
        await call('quickbooks_update_item', { Id: created.item, SyncToken: sync.item ?? '0', Active: false });
      });
      if (!passed) log.error(`cleanup leak: item ${created.item} (${tag}) is still active in the sandbox company`);
    }
    if (created.account !== undefined) {
      const passed = await step(steps, 'deactivate account (cleanup)', 'quickbooks_update_account', async () => {
        await call('quickbooks_update_account', {
          id: created.account,
          syncToken: sync.account ?? '0',
          active: false,
        });
      });
      if (!passed) {
        log.error(`cleanup leak: account ${created.account} (${tag}) is still active in the sandbox company`);
      }
    }
    const undeletable: Array<[string, string | undefined]> = [
      ['customer', created.customer],
      ['vendor', created.vendor],
      ['invoice', created.invoice],
      ['credit memo', created.creditMemo],
      ['journal entry', created.journalEntry],
      ['deposit', created.deposit],
      ['payment', created.payment],
      ['bill', created.bill],
      ['purchase order', created.purchaseOrder],
    ];
    for (const [kind, id] of undeletable) {
      if (id === undefined) continue;
      log.error(
        `cleanup gap: QuickBooks template set ships no delete tools; ${kind} ${id} (${tag}) stays in the sandbox company`,
      );
      steps.push(makeStep(`delete ${kind}`, undefined, 'skip', `no delete tool; ${kind} ${id} left tagged ${tag}`));
    }
  }
}

export const quickbooksScenario: Scenario = {
  integrationId: 'quickbooks',
  summary: 'list/read every entity; gated create → update lifecycle (creates skipped, updates probed by default)',
  async run(context: ScenarioContext): Promise<ScenarioStep[]> {
    const { tools, runId, log } = context;
    const missing = requireTools(tools, QUICKBOOKS_TOOLS);
    if (missing !== null) {
      return [makeStep('require tools', undefined, 'skip', missing)];
    }

    const steps: ScenarioStep[] = [];
    const allowWrites = process.env.MASTRA_SMOKE_QUICKBOOKS_ALLOW_WRITES === '1';
    if (!allowWrites) {
      log.warn(
        'MASTRA_SMOKE_QUICKBOOKS_ALLOW_WRITES is not 1: QuickBooks writes change company books and cannot be deleted ' +
          'through the toolset, so every create tool is skipped and update/send tools are probed only with a ' +
          'synthetic id QuickBooks must refuse. Set it only against a disposable Intuit sandbox company.',
      );
    }

    const listed: EntityIds = {};
    const accounts: AccountPick = {};
    await runListReads(context, steps, listed, accounts);

    const created: EntityIds = {};
    if (allowWrites) {
      await runWriteLifecycle(context, steps, created, accounts);
    } else {
      skipUngatedCreates(context, steps);
      await probeUpdates(context, steps);
    }

    // Prefer the run's own records for reads; fall back to pre-existing ones.
    const readIds: EntityIds = { ...listed, ...Object.fromEntries(Object.entries(created).filter(([, v]) => v)) };
    await runGetReads(context, steps, readIds, `${runId}-missing`);

    // Sending an invoice emails the customer, so this is always a
    // rejection-only probe against the synthetic id with no recipient override.
    steps.push(
      await probeExpectRejection(context, 'send invoice (missing id)', 'quickbooks_send_invoice', {
        invoiceId: `${runId}-missing`,
      }),
    );

    return steps;
  },
};
