// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createPlatformProxy } from '../../runtime/platform-proxy.js';
import type { ProviderToolsOptions } from '../../toolset.js';
import { applyToolFilter } from '../../toolset.js';
import { createAccountTool } from './tools/create-account.js';
import { createBillTool } from './tools/create-bill.js';
import { createCreditMemoTool } from './tools/create-credit-memo.js';
import { createCustomerTool } from './tools/create-customer.js';
import { createDepositTool } from './tools/create-deposit.js';
import { createInvoiceTool } from './tools/create-invoice.js';
import { createItemTool } from './tools/create-item.js';
import { createJournalEntryTool } from './tools/create-journal-entry.js';
import { createPaymentTool } from './tools/create-payment.js';
import { createPurchaseOrderTool } from './tools/create-purchase-order.js';
import { createVendorTool } from './tools/create-vendor.js';
import { getAccountTool } from './tools/get-account.js';
import { getBillTool } from './tools/get-bill.js';
import { getCreditMemoTool } from './tools/get-credit-memo.js';
import { getCustomerTool } from './tools/get-customer.js';
import { getDepositTool } from './tools/get-deposit.js';
import { getEstimateTool } from './tools/get-estimate.js';
import { getInvoiceTool } from './tools/get-invoice.js';
import { getItemTool } from './tools/get-item.js';
import { getJournalEntryTool } from './tools/get-journal-entry.js';
import { getPaymentTool } from './tools/get-payment.js';
import { getPurchaseOrderTool } from './tools/get-purchase-order.js';
import { getVendorTool } from './tools/get-vendor.js';
import { listAccountsTool } from './tools/list-accounts.js';
import { listCreditMemosTool } from './tools/list-credit-memos.js';
import { listCustomersTool } from './tools/list-customers.js';
import { listDepositsTool } from './tools/list-deposits.js';
import { listEstimatesTool } from './tools/list-estimates.js';
import { listInvoicesTool } from './tools/list-invoices.js';
import { listItemsTool } from './tools/list-items.js';
import { listJournalEntriesTool } from './tools/list-journal-entries.js';
import { listPaymentsTool } from './tools/list-payments.js';
import { listPurchaseOrdersTool } from './tools/list-purchase-orders.js';
import { listVendorsTool } from './tools/list-vendors.js';
import { queryEntitiesTool } from './tools/query-entities.js';
import { sendInvoiceTool } from './tools/send-invoice.js';
import { updateAccountTool } from './tools/update-account.js';
import { updateBillTool } from './tools/update-bill.js';
import { updateCreditMemoTool } from './tools/update-credit-memo.js';
import { updateDepositTool } from './tools/update-deposit.js';
import { updateEstimateTool } from './tools/update-estimate.js';
import { updateInvoiceTool } from './tools/update-invoice.js';
import { updateItemTool } from './tools/update-item.js';
import { updateJournalEntryTool } from './tools/update-journal-entry.js';
import { updatePaymentTool } from './tools/update-payment.js';
import { updatePurchaseOrderTool } from './tools/update-purchase-order.js';
import { updateVendorTool } from './tools/update-vendor.js';

export function createQuickbooksTools(options?: ProviderToolsOptions) {
  const platformProxy = createPlatformProxy({ connectionId: options?.connectionId, client: options?.client });
  const tools = {
    quickbooks_create_account: createAccountTool(platformProxy),
    quickbooks_create_bill: createBillTool(platformProxy),
    quickbooks_create_credit_memo: createCreditMemoTool(platformProxy),
    quickbooks_create_customer: createCustomerTool(platformProxy),
    quickbooks_create_deposit: createDepositTool(platformProxy),
    quickbooks_create_invoice: createInvoiceTool(platformProxy),
    quickbooks_create_item: createItemTool(platformProxy),
    quickbooks_create_journal_entry: createJournalEntryTool(platformProxy),
    quickbooks_create_payment: createPaymentTool(platformProxy),
    quickbooks_create_purchase_order: createPurchaseOrderTool(platformProxy),
    quickbooks_create_vendor: createVendorTool(platformProxy),
    quickbooks_get_account: getAccountTool(platformProxy),
    quickbooks_get_bill: getBillTool(platformProxy),
    quickbooks_get_credit_memo: getCreditMemoTool(platformProxy),
    quickbooks_get_customer: getCustomerTool(platformProxy),
    quickbooks_get_deposit: getDepositTool(platformProxy),
    quickbooks_get_estimate: getEstimateTool(platformProxy),
    quickbooks_get_invoice: getInvoiceTool(platformProxy),
    quickbooks_get_item: getItemTool(platformProxy),
    quickbooks_get_journal_entry: getJournalEntryTool(platformProxy),
    quickbooks_get_payment: getPaymentTool(platformProxy),
    quickbooks_get_purchase_order: getPurchaseOrderTool(platformProxy),
    quickbooks_get_vendor: getVendorTool(platformProxy),
    quickbooks_list_accounts: listAccountsTool(platformProxy),
    quickbooks_list_credit_memos: listCreditMemosTool(platformProxy),
    quickbooks_list_customers: listCustomersTool(platformProxy),
    quickbooks_list_deposits: listDepositsTool(platformProxy),
    quickbooks_list_estimates: listEstimatesTool(platformProxy),
    quickbooks_list_invoices: listInvoicesTool(platformProxy),
    quickbooks_list_items: listItemsTool(platformProxy),
    quickbooks_list_journal_entries: listJournalEntriesTool(platformProxy),
    quickbooks_list_payments: listPaymentsTool(platformProxy),
    quickbooks_list_purchase_orders: listPurchaseOrdersTool(platformProxy),
    quickbooks_list_vendors: listVendorsTool(platformProxy),
    quickbooks_query_entities: queryEntitiesTool(platformProxy),
    quickbooks_send_invoice: sendInvoiceTool(platformProxy),
    quickbooks_update_account: updateAccountTool(platformProxy),
    quickbooks_update_bill: updateBillTool(platformProxy),
    quickbooks_update_credit_memo: updateCreditMemoTool(platformProxy),
    quickbooks_update_deposit: updateDepositTool(platformProxy),
    quickbooks_update_estimate: updateEstimateTool(platformProxy),
    quickbooks_update_invoice: updateInvoiceTool(platformProxy),
    quickbooks_update_item: updateItemTool(platformProxy),
    quickbooks_update_journal_entry: updateJournalEntryTool(platformProxy),
    quickbooks_update_payment: updatePaymentTool(platformProxy),
    quickbooks_update_purchase_order: updatePurchaseOrderTool(platformProxy),
    quickbooks_update_vendor: updateVendorTool(platformProxy),
  };
  return applyToolFilter(tools, { allowTools: options?.allowTools, disallowTools: options?.disallowTools });
}
