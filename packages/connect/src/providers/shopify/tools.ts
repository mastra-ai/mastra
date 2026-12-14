// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createPlatformProxy } from '../../runtime/platform-proxy.js';
import type { ProviderToolsOptions } from '../../toolset.js';
import { applyToolFilter } from '../../toolset.js';
import { acceptFulfillmentRequestTool } from './tools/accept-fulfillment-request.js';
import { activateAutomaticDiscountTool } from './tools/activate-automatic-discount.js';
import { activateDiscountCodeTool } from './tools/activate-discount-code.js';
import { activateInventoryItemAtLocationTool } from './tools/activate-inventory-item-at-location.js';
import { approveReturnTool } from './tools/approve-return.js';
import { calculateDraftOrderTool } from './tools/calculate-draft-order.js';
import { calculateRefundTool } from './tools/calculate-refund.js';
import { cancelFulfillmentRequestTool } from './tools/cancel-fulfillment-request.js';
import { cancelFulfillmentTool } from './tools/cancel-fulfillment.js';
import { cancelOrderTool } from './tools/cancel-order.js';
import { cancelReturnTool } from './tools/cancel-return.js';
import { closeOrderTool } from './tools/close-order.js';
import { closeReturnTool } from './tools/close-return.js';
import { completeDraftOrderTool } from './tools/complete-draft-order.js';
import { createAutomaticDiscountBxgyTool } from './tools/create-automatic-discount-bxgy.js';
import { createAutomaticDiscountFreeShippingTool } from './tools/create-automatic-discount-free-shipping.js';
import { createAutomaticDiscountTool } from './tools/create-automatic-discount.js';
import { createCollectionTool } from './tools/create-collection.js';
import { createCompanyTool } from './tools/create-company.js';
import { createCustomerAddressTool } from './tools/create-customer-address.js';
import { createCustomerTool } from './tools/create-customer.js';
import { createDiscountCodeBasicTool } from './tools/create-discount-code-basic.js';
import { createDiscountCodeBxgyTool } from './tools/create-discount-code-bxgy.js';
import { createDiscountCodeFreeShippingTool } from './tools/create-discount-code-free-shipping.js';
import { createDraftOrderTool } from './tools/create-draft-order.js';
import { createFileTool } from './tools/create-file.js';
import { createFulfillmentTool } from './tools/create-fulfillment.js';
import { createGiftCardTool } from './tools/create-gift-card.js';
import { createMarketTool } from './tools/create-market.js';
import { createMetafieldDefinitionTool } from './tools/create-metafield-definition.js';
import { createMetaobjectDefinitionTool } from './tools/create-metaobject-definition.js';
import { createMetaobjectTool } from './tools/create-metaobject.js';
import { createProductMediaTool } from './tools/create-product-media.js';
import { createProductOptionsTool } from './tools/create-product-options.js';
import { createProductVariantsTool } from './tools/create-product-variants.js';
import { createProductTool } from './tools/create-product.js';
import { createRefundTool } from './tools/create-refund.js';
import { createReturnTool } from './tools/create-return.js';
import { createStagedUploadTool } from './tools/create-staged-upload.js';
import { createUrlRedirectTool } from './tools/create-url-redirect.js';
import { createWebhookSubscriptionTool } from './tools/create-webhook-subscription.js';
import { deactivateAutomaticDiscountTool } from './tools/deactivate-automatic-discount.js';
import { deactivateDiscountCodeTool } from './tools/deactivate-discount-code.js';
import { deactivateInventoryItemAtLocationTool } from './tools/deactivate-inventory-item-at-location.js';
import { declineReturnTool } from './tools/decline-return.js';
import { deleteAutomaticDiscountTool } from './tools/delete-automatic-discount.js';
import { deleteCollectionTool } from './tools/delete-collection.js';
import { deleteCustomerAddressTool } from './tools/delete-customer-address.js';
import { deleteCustomerTool } from './tools/delete-customer.js';
import { deleteDiscountCodeTool } from './tools/delete-discount-code.js';
import { deleteDraftOrderTool } from './tools/delete-draft-order.js';
import { deleteFilesTool } from './tools/delete-files.js';
import { deleteMarketTool } from './tools/delete-market.js';
import { deleteMetafieldDefinitionTool } from './tools/delete-metafield-definition.js';
import { deleteMetafieldsTool } from './tools/delete-metafields.js';
import { deleteMetaobjectDefinitionTool } from './tools/delete-metaobject-definition.js';
import { deleteMetaobjectTool } from './tools/delete-metaobject.js';
import { deleteProductMediaTool } from './tools/delete-product-media.js';
import { deleteProductOptionsTool } from './tools/delete-product-options.js';
import { deleteProductVariantsTool } from './tools/delete-product-variants.js';
import { deleteProductTool } from './tools/delete-product.js';
import { deleteUrlRedirectTool } from './tools/delete-url-redirect.js';
import { deleteWebhookSubscriptionTool } from './tools/delete-webhook-subscription.js';
import { disableGiftCardTool } from './tools/disable-gift-card.js';
import { generateCustomerActivationUrlTool } from './tools/generate-customer-activation-url.js';
import { getCollectionTool } from './tools/get-collection.js';
import { getCompanyTool } from './tools/get-company.js';
import { getCustomerByIdentifierTool } from './tools/get-customer-by-identifier.js';
import { getCustomerSegmentTool } from './tools/get-customer-segment.js';
import { getCustomerTool } from './tools/get-customer.js';
import { getDiscountTool } from './tools/get-discount.js';
import { getDraftOrderTool } from './tools/get-draft-order.js';
import { getFileTool } from './tools/get-file.js';
import { getFulfillmentOrderTool } from './tools/get-fulfillment-order.js';
import { getFulfillmentTool } from './tools/get-fulfillment.js';
import { getGiftCardTool } from './tools/get-gift-card.js';
import { getInventoryItemTool } from './tools/get-inventory-item.js';
import { getLocationTool } from './tools/get-location.js';
import { getMarketTool } from './tools/get-market.js';
import { getMetaobjectByHandleTool } from './tools/get-metaobject-by-handle.js';
import { getMetaobjectTool } from './tools/get-metaobject.js';
import { getOrderByIdentifierTool } from './tools/get-order-by-identifier.js';
import { getOrderTool } from './tools/get-order.js';
import { getProductByIdentifierTool } from './tools/get-product-by-identifier.js';
import { getProductTool } from './tools/get-product.js';
import { getReturnTool } from './tools/get-return.js';
import { getShopTool } from './tools/get-shop.js';
import { holdFulfillmentOrderTool } from './tools/hold-fulfillment-order.js';
import { listAbandonedCheckoutsTool } from './tools/list-abandoned-checkouts.js';
import { listCollectionsTool } from './tools/list-collections.js';
import { listCompaniesTool } from './tools/list-companies.js';
import { listCustomerSegmentsTool } from './tools/list-customer-segments.js';
import { listCustomersTool } from './tools/list-customers.js';
import { listDiscountsTool } from './tools/list-discounts.js';
import { listDraftOrdersTool } from './tools/list-draft-orders.js';
import { listEventsTool } from './tools/list-events.js';
import { listFilesTool } from './tools/list-files.js';
import { listFulfillmentOrdersTool } from './tools/list-fulfillment-orders.js';
import { listGiftCardsTool } from './tools/list-gift-cards.js';
import { listInventoryLevelsTool } from './tools/list-inventory-levels.js';
import { listLocationsTool } from './tools/list-locations.js';
import { listMarketsTool } from './tools/list-markets.js';
import { listMetafieldDefinitionsTool } from './tools/list-metafield-definitions.js';
import { listMetaobjectDefinitionsTool } from './tools/list-metaobject-definitions.js';
import { listMetaobjectsTool } from './tools/list-metaobjects.js';
import { listOrderTransactionsTool } from './tools/list-order-transactions.js';
import { listOrdersTool } from './tools/list-orders.js';
import { listProductsTool } from './tools/list-products.js';
import { listPublicationsTool } from './tools/list-publications.js';
import { listRefundsTool } from './tools/list-refunds.js';
import { listUrlRedirectsTool } from './tools/list-url-redirects.js';
import { listWebhookSubscriptionsTool } from './tools/list-webhook-subscriptions.js';
import { markOrderAsPaidTool } from './tools/mark-order-as-paid.js';
import { moveFulfillmentOrderTool } from './tools/move-fulfillment-order.js';
import { moveInventoryQuantitiesTool } from './tools/move-inventory-quantities.js';
import { openOrderTool } from './tools/open-order.js';
import { publishResourceTool } from './tools/publish-resource.js';
import { rejectFulfillmentRequestTool } from './tools/reject-fulfillment-request.js';
import { releaseFulfillmentHoldTool } from './tools/release-fulfillment-hold.js';
import { sendCustomerAccountInviteTool } from './tools/send-customer-account-invite.js';
import { sendDraftOrderInvoiceTool } from './tools/send-draft-order-invoice.js';
import { setCustomerEmailMarketingConsentTool } from './tools/set-customer-email-marketing-consent.js';
import { setCustomerSmsMarketingConsentTool } from './tools/set-customer-sms-marketing-consent.js';
import { setInventoryQuantitiesTool } from './tools/set-inventory-quantities.js';
import { setMetafieldsTool } from './tools/set-metafields.js';
import { submitFulfillmentRequestTool } from './tools/submit-fulfillment-request.js';
import { tagsAddTool } from './tools/tags-add.js';
import { tagsRemoveTool } from './tools/tags-remove.js';
import { unpublishResourceTool } from './tools/unpublish-resource.js';
import { updateAutomaticDiscountBxgyTool } from './tools/update-automatic-discount-bxgy.js';
import { updateAutomaticDiscountFreeShippingTool } from './tools/update-automatic-discount-free-shipping.js';
import { updateAutomaticDiscountTool } from './tools/update-automatic-discount.js';
import { updateCollectionTool } from './tools/update-collection.js';
import { updateCompanyTool } from './tools/update-company.js';
import { updateCustomerAddressTool } from './tools/update-customer-address.js';
import { updateCustomerTool } from './tools/update-customer.js';
import { updateDiscountCodeBasicTool } from './tools/update-discount-code-basic.js';
import { updateDiscountCodeBxgyTool } from './tools/update-discount-code-bxgy.js';
import { updateDiscountCodeFreeShippingTool } from './tools/update-discount-code-free-shipping.js';
import { updateDraftOrderTool } from './tools/update-draft-order.js';
import { updateFileTool } from './tools/update-file.js';
import { updateFulfillmentTrackingTool } from './tools/update-fulfillment-tracking.js';
import { updateGiftCardTool } from './tools/update-gift-card.js';
import { updateInventoryItemTool } from './tools/update-inventory-item.js';
import { updateMarketTool } from './tools/update-market.js';
import { updateMetafieldDefinitionTool } from './tools/update-metafield-definition.js';
import { updateMetaobjectDefinitionTool } from './tools/update-metaobject-definition.js';
import { updateMetaobjectTool } from './tools/update-metaobject.js';
import { updateOrderTool } from './tools/update-order.js';
import { updateProductMediaTool } from './tools/update-product-media.js';
import { updateProductOptionsTool } from './tools/update-product-options.js';
import { updateProductVariantsTool } from './tools/update-product-variants.js';
import { updateProductTool } from './tools/update-product.js';
import { updateUrlRedirectTool } from './tools/update-url-redirect.js';
import { updateWebhookSubscriptionTool } from './tools/update-webhook-subscription.js';
import { upsertMetaobjectTool } from './tools/upsert-metaobject.js';

export function createShopifyTools(options?: ProviderToolsOptions) {
  const platformProxy = createPlatformProxy({ connectionId: options?.connectionId, client: options?.client });
  const tools = {
    shopify_accept_fulfillment_request: acceptFulfillmentRequestTool(platformProxy),
    shopify_activate_automatic_discount: activateAutomaticDiscountTool(platformProxy),
    shopify_activate_discount_code: activateDiscountCodeTool(platformProxy),
    shopify_activate_inventory_item_at_location: activateInventoryItemAtLocationTool(platformProxy),
    shopify_approve_return: approveReturnTool(platformProxy),
    shopify_calculate_draft_order: calculateDraftOrderTool(platformProxy),
    shopify_calculate_refund: calculateRefundTool(platformProxy),
    shopify_cancel_fulfillment_request: cancelFulfillmentRequestTool(platformProxy),
    shopify_cancel_fulfillment: cancelFulfillmentTool(platformProxy),
    shopify_cancel_order: cancelOrderTool(platformProxy),
    shopify_cancel_return: cancelReturnTool(platformProxy),
    shopify_close_order: closeOrderTool(platformProxy),
    shopify_close_return: closeReturnTool(platformProxy),
    shopify_complete_draft_order: completeDraftOrderTool(platformProxy),
    shopify_create_automatic_discount_bxgy: createAutomaticDiscountBxgyTool(platformProxy),
    shopify_create_automatic_discount_free_shipping: createAutomaticDiscountFreeShippingTool(platformProxy),
    shopify_create_automatic_discount: createAutomaticDiscountTool(platformProxy),
    shopify_create_collection: createCollectionTool(platformProxy),
    shopify_create_company: createCompanyTool(platformProxy),
    shopify_create_customer_address: createCustomerAddressTool(platformProxy),
    shopify_create_customer: createCustomerTool(platformProxy),
    shopify_create_discount_code_basic: createDiscountCodeBasicTool(platformProxy),
    shopify_create_discount_code_bxgy: createDiscountCodeBxgyTool(platformProxy),
    shopify_create_discount_code_free_shipping: createDiscountCodeFreeShippingTool(platformProxy),
    shopify_create_draft_order: createDraftOrderTool(platformProxy),
    shopify_create_file: createFileTool(platformProxy),
    shopify_create_fulfillment: createFulfillmentTool(platformProxy),
    shopify_create_gift_card: createGiftCardTool(platformProxy),
    shopify_create_market: createMarketTool(platformProxy),
    shopify_create_metafield_definition: createMetafieldDefinitionTool(platformProxy),
    shopify_create_metaobject_definition: createMetaobjectDefinitionTool(platformProxy),
    shopify_create_metaobject: createMetaobjectTool(platformProxy),
    shopify_create_product_media: createProductMediaTool(platformProxy),
    shopify_create_product_options: createProductOptionsTool(platformProxy),
    shopify_create_product_variants: createProductVariantsTool(platformProxy),
    shopify_create_product: createProductTool(platformProxy),
    shopify_create_refund: createRefundTool(platformProxy),
    shopify_create_return: createReturnTool(platformProxy),
    shopify_create_staged_upload: createStagedUploadTool(platformProxy),
    shopify_create_url_redirect: createUrlRedirectTool(platformProxy),
    shopify_create_webhook_subscription: createWebhookSubscriptionTool(platformProxy),
    shopify_deactivate_automatic_discount: deactivateAutomaticDiscountTool(platformProxy),
    shopify_deactivate_discount_code: deactivateDiscountCodeTool(platformProxy),
    shopify_deactivate_inventory_item_at_location: deactivateInventoryItemAtLocationTool(platformProxy),
    shopify_decline_return: declineReturnTool(platformProxy),
    shopify_delete_automatic_discount: deleteAutomaticDiscountTool(platformProxy),
    shopify_delete_collection: deleteCollectionTool(platformProxy),
    shopify_delete_customer_address: deleteCustomerAddressTool(platformProxy),
    shopify_delete_customer: deleteCustomerTool(platformProxy),
    shopify_delete_discount_code: deleteDiscountCodeTool(platformProxy),
    shopify_delete_draft_order: deleteDraftOrderTool(platformProxy),
    shopify_delete_files: deleteFilesTool(platformProxy),
    shopify_delete_market: deleteMarketTool(platformProxy),
    shopify_delete_metafield_definition: deleteMetafieldDefinitionTool(platformProxy),
    shopify_delete_metafields: deleteMetafieldsTool(platformProxy),
    shopify_delete_metaobject_definition: deleteMetaobjectDefinitionTool(platformProxy),
    shopify_delete_metaobject: deleteMetaobjectTool(platformProxy),
    shopify_delete_product_media: deleteProductMediaTool(platformProxy),
    shopify_delete_product_options: deleteProductOptionsTool(platformProxy),
    shopify_delete_product_variants: deleteProductVariantsTool(platformProxy),
    shopify_delete_product: deleteProductTool(platformProxy),
    shopify_delete_url_redirect: deleteUrlRedirectTool(platformProxy),
    shopify_delete_webhook_subscription: deleteWebhookSubscriptionTool(platformProxy),
    shopify_disable_gift_card: disableGiftCardTool(platformProxy),
    shopify_generate_customer_activation_url: generateCustomerActivationUrlTool(platformProxy),
    shopify_get_collection: getCollectionTool(platformProxy),
    shopify_get_company: getCompanyTool(platformProxy),
    shopify_get_customer_by_identifier: getCustomerByIdentifierTool(platformProxy),
    shopify_get_customer_segment: getCustomerSegmentTool(platformProxy),
    shopify_get_customer: getCustomerTool(platformProxy),
    shopify_get_discount: getDiscountTool(platformProxy),
    shopify_get_draft_order: getDraftOrderTool(platformProxy),
    shopify_get_file: getFileTool(platformProxy),
    shopify_get_fulfillment_order: getFulfillmentOrderTool(platformProxy),
    shopify_get_fulfillment: getFulfillmentTool(platformProxy),
    shopify_get_gift_card: getGiftCardTool(platformProxy),
    shopify_get_inventory_item: getInventoryItemTool(platformProxy),
    shopify_get_location: getLocationTool(platformProxy),
    shopify_get_market: getMarketTool(platformProxy),
    shopify_get_metaobject_by_handle: getMetaobjectByHandleTool(platformProxy),
    shopify_get_metaobject: getMetaobjectTool(platformProxy),
    shopify_get_order_by_identifier: getOrderByIdentifierTool(platformProxy),
    shopify_get_order: getOrderTool(platformProxy),
    shopify_get_product_by_identifier: getProductByIdentifierTool(platformProxy),
    shopify_get_product: getProductTool(platformProxy),
    shopify_get_return: getReturnTool(platformProxy),
    shopify_get_shop: getShopTool(platformProxy),
    shopify_hold_fulfillment_order: holdFulfillmentOrderTool(platformProxy),
    shopify_list_abandoned_checkouts: listAbandonedCheckoutsTool(platformProxy),
    shopify_list_collections: listCollectionsTool(platformProxy),
    shopify_list_companies: listCompaniesTool(platformProxy),
    shopify_list_customer_segments: listCustomerSegmentsTool(platformProxy),
    shopify_list_customers: listCustomersTool(platformProxy),
    shopify_list_discounts: listDiscountsTool(platformProxy),
    shopify_list_draft_orders: listDraftOrdersTool(platformProxy),
    shopify_list_events: listEventsTool(platformProxy),
    shopify_list_files: listFilesTool(platformProxy),
    shopify_list_fulfillment_orders: listFulfillmentOrdersTool(platformProxy),
    shopify_list_gift_cards: listGiftCardsTool(platformProxy),
    shopify_list_inventory_levels: listInventoryLevelsTool(platformProxy),
    shopify_list_locations: listLocationsTool(platformProxy),
    shopify_list_markets: listMarketsTool(platformProxy),
    shopify_list_metafield_definitions: listMetafieldDefinitionsTool(platformProxy),
    shopify_list_metaobject_definitions: listMetaobjectDefinitionsTool(platformProxy),
    shopify_list_metaobjects: listMetaobjectsTool(platformProxy),
    shopify_list_order_transactions: listOrderTransactionsTool(platformProxy),
    shopify_list_orders: listOrdersTool(platformProxy),
    shopify_list_products: listProductsTool(platformProxy),
    shopify_list_publications: listPublicationsTool(platformProxy),
    shopify_list_refunds: listRefundsTool(platformProxy),
    shopify_list_url_redirects: listUrlRedirectsTool(platformProxy),
    shopify_list_webhook_subscriptions: listWebhookSubscriptionsTool(platformProxy),
    shopify_mark_order_as_paid: markOrderAsPaidTool(platformProxy),
    shopify_move_fulfillment_order: moveFulfillmentOrderTool(platformProxy),
    shopify_move_inventory_quantities: moveInventoryQuantitiesTool(platformProxy),
    shopify_open_order: openOrderTool(platformProxy),
    shopify_publish_resource: publishResourceTool(platformProxy),
    shopify_reject_fulfillment_request: rejectFulfillmentRequestTool(platformProxy),
    shopify_release_fulfillment_hold: releaseFulfillmentHoldTool(platformProxy),
    shopify_send_customer_account_invite: sendCustomerAccountInviteTool(platformProxy),
    shopify_send_draft_order_invoice: sendDraftOrderInvoiceTool(platformProxy),
    shopify_set_customer_email_marketing_consent: setCustomerEmailMarketingConsentTool(platformProxy),
    shopify_set_customer_sms_marketing_consent: setCustomerSmsMarketingConsentTool(platformProxy),
    shopify_set_inventory_quantities: setInventoryQuantitiesTool(platformProxy),
    shopify_set_metafields: setMetafieldsTool(platformProxy),
    shopify_submit_fulfillment_request: submitFulfillmentRequestTool(platformProxy),
    shopify_tags_add: tagsAddTool(platformProxy),
    shopify_tags_remove: tagsRemoveTool(platformProxy),
    shopify_unpublish_resource: unpublishResourceTool(platformProxy),
    shopify_update_automatic_discount_bxgy: updateAutomaticDiscountBxgyTool(platformProxy),
    shopify_update_automatic_discount_free_shipping: updateAutomaticDiscountFreeShippingTool(platformProxy),
    shopify_update_automatic_discount: updateAutomaticDiscountTool(platformProxy),
    shopify_update_collection: updateCollectionTool(platformProxy),
    shopify_update_company: updateCompanyTool(platformProxy),
    shopify_update_customer_address: updateCustomerAddressTool(platformProxy),
    shopify_update_customer: updateCustomerTool(platformProxy),
    shopify_update_discount_code_basic: updateDiscountCodeBasicTool(platformProxy),
    shopify_update_discount_code_bxgy: updateDiscountCodeBxgyTool(platformProxy),
    shopify_update_discount_code_free_shipping: updateDiscountCodeFreeShippingTool(platformProxy),
    shopify_update_draft_order: updateDraftOrderTool(platformProxy),
    shopify_update_file: updateFileTool(platformProxy),
    shopify_update_fulfillment_tracking: updateFulfillmentTrackingTool(platformProxy),
    shopify_update_gift_card: updateGiftCardTool(platformProxy),
    shopify_update_inventory_item: updateInventoryItemTool(platformProxy),
    shopify_update_market: updateMarketTool(platformProxy),
    shopify_update_metafield_definition: updateMetafieldDefinitionTool(platformProxy),
    shopify_update_metaobject_definition: updateMetaobjectDefinitionTool(platformProxy),
    shopify_update_metaobject: updateMetaobjectTool(platformProxy),
    shopify_update_order: updateOrderTool(platformProxy),
    shopify_update_product_media: updateProductMediaTool(platformProxy),
    shopify_update_product_options: updateProductOptionsTool(platformProxy),
    shopify_update_product_variants: updateProductVariantsTool(platformProxy),
    shopify_update_product: updateProductTool(platformProxy),
    shopify_update_url_redirect: updateUrlRedirectTool(platformProxy),
    shopify_update_webhook_subscription: updateWebhookSubscriptionTool(platformProxy),
    shopify_upsert_metaobject: upsertMetaobjectTool(platformProxy),
  };
  return applyToolFilter(tools, { allowTools: options?.allowTools, disallowTools: options?.disallowTools });
}
