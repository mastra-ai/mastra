import { randomInt } from 'node:crypto';

import type { Scenario, ScenarioContext, ScenarioStep } from '../scenario.js';
import { errorMessage, makeStep, probeTool, requireTools, runReadBatch } from '../scenario.js';

/**
 * Shopify scenario: reads the shop, locations, and every list surface, then
 * runs full lifecycles on run-tagged fixtures — a DRAFT product with options,
 * variants, media, inventory, and metafields; a collection; a customer with an
 * address and marketing consent; a draft order; code and automatic discounts
 * (basic, BxGy, free shipping) created with a start date a year out so they
 * never apply to a real cart; a metaobject definition and metaobject; a file;
 * and a URL redirect — and deletes everything it created.
 *
 * Shopify's discountCodeActivate / discountAutomaticActivate reset startsAt to
 * NOW, so activating a run-created discount would make it live on real carts.
 * By default the activate tools probe synthetic ids;
 * `MASTRA_SMOKE_SHOPIFY_ALLOW_DISCOUNT_ACTIVATION=1` opts a disposable
 * development store into a real activate→deactivate cycle on the run's own
 * discounts. Publishing — even of the run's DRAFT product — changes sales
 * channel visibility, so publish/unpublish likewise probe synthetic ids unless
 * `MASTRA_SMOKE_SHOPIFY_ALLOW_PUBLISH=1`.
 *
 * Orders cannot be deleted through the API, so the order chain (completing a
 * draft order into a real $1 order, marking it paid, fulfilling and cancelling
 * the fulfillment, closing/reopening, and refunding) only runs when
 * `MASTRA_SMOKE_SHOPIFY_ALLOW_ORDERS=1` opts a disposable development store
 * in; the run-tagged refunded order stays in the store's order history. Unset,
 * every order/fulfillment/refund/return tool is probed with synthetic ids that
 * cannot match a real record. Gift cards create a real financial liability, so
 * `MASTRA_SMOKE_SHOPIFY_ALLOW_GIFT_CARDS=1` gates a $1 card that is disabled
 * as cleanup; markets change the store's selling configuration, so
 * `MASTRA_SMOKE_SHOPIFY_ALLOW_MARKETS=1` gates a market create/delete.
 *
 * Webhook subscriptions deliver shop-wide events (e.g. PRODUCTS_UPDATE for
 * every product on the store) to an external URL, so the scenario never
 * registers one by default — the create tool is a recorded skip, and
 * update/delete probe synthetic ids. The lifecycle runs only when
 * `MASTRA_SMOKE_SHOPIFY_ALLOW_WEBHOOKS=1` opts a disposable development store
 * in AND `MASTRA_SMOKE_SHOPIFY_WEBHOOK_CALLBACK_URL` names an https endpoint
 * the operator controls; the subscription is deleted at the end and the
 * delete reply is checked for the deleted id.
 *
 * Shopify mutations report failures as `userErrors` inside HTTP-200 replies,
 * and most generated tools pass those through instead of throwing. Every call
 * here goes through a user-error check, and mutation steps verify the
 * record/ID/status the reply promised (`deleted…Id`, `success`, `activated`),
 * so a step — cleanup especially — fails instead of silently passing when the
 * provider did nothing.
 *
 * Nothing notifies anyone real: the customer lives on example.com and is never
 * invited (the invite and draft-order-invoice emails are probed with synthetic
 * ids), fulfillment and refund calls pass notify=false, and the product stays
 * DRAFT. Companies have create/get/update but no delete tool, so creation is
 * exercised as a blank-name rejection probe and get/update use the first
 * existing company or synthetic ids.
 *
 * Moving inventory and activating/deactivating an inventory location need a
 * second location; with a single-location shop those tools are probed with
 * synthetic ids instead.
 */

const SHOPIFY_TOOLS = [
  'shopify_accept_fulfillment_request',
  'shopify_activate_automatic_discount',
  'shopify_activate_discount_code',
  'shopify_activate_inventory_item_at_location',
  'shopify_approve_return',
  'shopify_calculate_draft_order',
  'shopify_calculate_refund',
  'shopify_cancel_fulfillment',
  'shopify_cancel_fulfillment_request',
  'shopify_cancel_order',
  'shopify_cancel_return',
  'shopify_close_order',
  'shopify_close_return',
  'shopify_complete_draft_order',
  'shopify_create_automatic_discount',
  'shopify_create_automatic_discount_bxgy',
  'shopify_create_automatic_discount_free_shipping',
  'shopify_create_collection',
  'shopify_create_company',
  'shopify_create_customer',
  'shopify_create_customer_address',
  'shopify_create_discount_code_basic',
  'shopify_create_discount_code_bxgy',
  'shopify_create_discount_code_free_shipping',
  'shopify_create_draft_order',
  'shopify_create_file',
  'shopify_create_fulfillment',
  'shopify_create_gift_card',
  'shopify_create_market',
  'shopify_create_metafield_definition',
  'shopify_create_metaobject',
  'shopify_create_metaobject_definition',
  'shopify_create_product',
  'shopify_create_product_media',
  'shopify_create_product_options',
  'shopify_create_product_variants',
  'shopify_create_refund',
  'shopify_create_return',
  'shopify_create_staged_upload',
  'shopify_create_url_redirect',
  'shopify_create_webhook_subscription',
  'shopify_deactivate_automatic_discount',
  'shopify_deactivate_discount_code',
  'shopify_deactivate_inventory_item_at_location',
  'shopify_decline_return',
  'shopify_delete_automatic_discount',
  'shopify_delete_collection',
  'shopify_delete_customer',
  'shopify_delete_customer_address',
  'shopify_delete_discount_code',
  'shopify_delete_draft_order',
  'shopify_delete_files',
  'shopify_delete_market',
  'shopify_delete_metafield_definition',
  'shopify_delete_metafields',
  'shopify_delete_metaobject',
  'shopify_delete_metaobject_definition',
  'shopify_delete_product',
  'shopify_delete_product_media',
  'shopify_delete_product_options',
  'shopify_delete_product_variants',
  'shopify_delete_url_redirect',
  'shopify_delete_webhook_subscription',
  'shopify_disable_gift_card',
  'shopify_generate_customer_activation_url',
  'shopify_get_collection',
  'shopify_get_company',
  'shopify_get_customer',
  'shopify_get_customer_by_identifier',
  'shopify_get_customer_segment',
  'shopify_get_discount',
  'shopify_get_draft_order',
  'shopify_get_file',
  'shopify_get_fulfillment',
  'shopify_get_fulfillment_order',
  'shopify_get_gift_card',
  'shopify_get_inventory_item',
  'shopify_get_location',
  'shopify_get_market',
  'shopify_get_metaobject',
  'shopify_get_metaobject_by_handle',
  'shopify_get_order',
  'shopify_get_order_by_identifier',
  'shopify_get_product',
  'shopify_get_product_by_identifier',
  'shopify_get_return',
  'shopify_get_shop',
  'shopify_hold_fulfillment_order',
  'shopify_list_abandoned_checkouts',
  'shopify_list_collections',
  'shopify_list_companies',
  'shopify_list_customer_segments',
  'shopify_list_customers',
  'shopify_list_discounts',
  'shopify_list_draft_orders',
  'shopify_list_events',
  'shopify_list_files',
  'shopify_list_fulfillment_orders',
  'shopify_list_gift_cards',
  'shopify_list_inventory_levels',
  'shopify_list_locations',
  'shopify_list_markets',
  'shopify_list_metafield_definitions',
  'shopify_list_metaobject_definitions',
  'shopify_list_metaobjects',
  'shopify_list_order_transactions',
  'shopify_list_orders',
  'shopify_list_products',
  'shopify_list_publications',
  'shopify_list_refunds',
  'shopify_list_url_redirects',
  'shopify_list_webhook_subscriptions',
  'shopify_mark_order_as_paid',
  'shopify_move_fulfillment_order',
  'shopify_move_inventory_quantities',
  'shopify_open_order',
  'shopify_publish_resource',
  'shopify_reject_fulfillment_request',
  'shopify_release_fulfillment_hold',
  'shopify_send_customer_account_invite',
  'shopify_send_draft_order_invoice',
  'shopify_set_customer_email_marketing_consent',
  'shopify_set_customer_sms_marketing_consent',
  'shopify_set_inventory_quantities',
  'shopify_set_metafields',
  'shopify_submit_fulfillment_request',
  'shopify_tags_add',
  'shopify_tags_remove',
  'shopify_unpublish_resource',
  'shopify_update_automatic_discount',
  'shopify_update_automatic_discount_bxgy',
  'shopify_update_automatic_discount_free_shipping',
  'shopify_update_collection',
  'shopify_update_company',
  'shopify_update_customer',
  'shopify_update_customer_address',
  'shopify_update_discount_code_basic',
  'shopify_update_discount_code_bxgy',
  'shopify_update_discount_code_free_shipping',
  'shopify_update_draft_order',
  'shopify_update_file',
  'shopify_update_fulfillment_tracking',
  'shopify_update_gift_card',
  'shopify_update_inventory_item',
  'shopify_update_market',
  'shopify_update_metafield_definition',
  'shopify_update_metaobject',
  'shopify_update_metaobject_definition',
  'shopify_update_order',
  'shopify_update_product',
  'shopify_update_product_media',
  'shopify_update_product_options',
  'shopify_update_product_variants',
  'shopify_update_url_redirect',
  'shopify_update_webhook_subscription',
  'shopify_upsert_metaobject',
] as const;

/** Shopify's own demo CDN image, so the media fetch never leaves Shopify. */
const PLACEHOLDER_IMAGE = 'https://cdn.shopify.com/s/files/1/0533/2089/files/placeholder-images-image_large.png';

/** Not-found / rejected-payload answers a GraphQL probe may legitimately get. */
const NOT_FOUND =
  /not found|does not exist|doesn.t exist|could not be found|couldn.t find|no longer exists|invalid id|invalid global id|status=(400|404|409|422)/i;

/** Synthetic Shopify GID large enough that no real record matches. */
function syntheticGid(type: string): string {
  return `gid://shopify/${type}/${randomInt(9 * 10 ** 12, 10 ** 13)}`;
}

/** probeTool with Shopify's wider not-found vocabulary accepted by default. */
function probe(
  call: ScenarioContext['call'],
  tools: ScenarioContext['tools'],
  name: string,
  toolId: string,
  input: Record<string, unknown>,
  acceptable: RegExp = NOT_FOUND,
): Promise<ScenarioStep> {
  return probeTool(call, tools, name, toolId, input, acceptable);
}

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

/**
 * Keys under which Shopify's GraphQL mutations report per-field failures in an
 * HTTP-200 reply. Many generated tools pass these through instead of throwing,
 * so a mutation can "succeed" (resolve) while having done nothing — e.g.
 * webhookSubscriptionDelete answers 200 with
 * `{ userErrors: [...], deletedWebhookSubscriptionId: null }`.
 */
const USER_ERROR_KEYS = ['userErrors', 'user_errors', 'mediaUserErrors', 'orderCancelUserErrors'] as const;

/** Formats a reply's non-empty user-error array, or undefined when clean. */
function userErrorText(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null) return undefined;
  for (const key of USER_ERROR_KEYS) {
    const errors = (result as Record<string, unknown>)[key];
    if (!Array.isArray(errors) || errors.length === 0) continue;
    const text = errors
      .map(entry => {
        const error = entry as { field?: unknown; message?: unknown };
        const field = Array.isArray(error.field) && error.field.length > 0 ? `${error.field.join('.')}: ` : '';
        return typeof error.message === 'string' ? `${field}${error.message}` : JSON.stringify(entry);
      })
      .join('; ');
    return `${key}: ${text}`;
  }
  return undefined;
}

/**
 * Wraps the runner's `call` so every HTTP-200 reply carrying user errors
 * throws instead of resolving. Steps then fail (and cleanup logs a leak) on
 * results the provider itself flagged as not done; probes still pass when the
 * surfaced message matches their not-found vocabulary.
 */
function withUserErrorCheck(call: ScenarioContext['call']): ScenarioContext['call'] {
  return async <T>(toolId: string, input: unknown): Promise<T> => {
    const result = await call<T>(toolId, input);
    const failure = userErrorText(result);
    if (failure) throw new Error(`${toolId} returned ${failure}`);
    return result;
  };
}

/**
 * The runner does not validate tool outputs, so an HTTP-200 mutation reply
 * must be checked for the record/ID/status it promised: `deleted…Id: null`
 * or `success: false` with empty userErrors still means nothing happened.
 */
function required<T>(value: T | null | undefined, detail: string): T {
  if (value == null) throw new Error(detail);
  return value;
}

/** Like `required` for booleans/conditions: throws with `detail` when falsy. */
function ensure(condition: unknown, detail: string): void {
  if (!condition) throw new Error(detail);
}

/**
 * Exercise a create endpoint with an input the provider must refuse (blank
 * name, negative amount). Unlike probeTool, an unexpected success is a FAIL:
 * these are tools whose created record the toolset cannot delete, so a
 * success is a leak and gets logged for manual cleanup.
 */
async function expectRejected(
  ctx: ScenarioContext,
  steps: ScenarioStep[],
  name: string,
  toolId: string,
  input: unknown,
  acceptable: RegExp,
): Promise<void> {
  if (!ctx.tools[toolId]) {
    steps.push(makeStep(name, toolId, 'skip', 'tool not in project toolset'));
    return;
  }
  try {
    const result = await ctx.call(toolId, input);
    ctx.log.error(`${toolId} accepted an invalid payload and may have leaked a record`, result);
    steps.push(makeStep(name, toolId, 'fail', 'provider accepted a payload it should refuse; possible leaked record'));
  } catch (error) {
    const msg = errorMessage(error);
    steps.push(
      acceptable.test(msg)
        ? makeStep(name, toolId, 'pass', `expected rejection: ${msg.slice(0, 120)}`)
        : makeStep(name, toolId, 'fail', msg),
    );
  }
}

interface ShopInfo {
  locationId?: string;
  secondLocationId?: string;
  publicationId?: string;
}

async function runShopReads(ctx: ScenarioContext, steps: ScenarioStep[]): Promise<ShopInfo> {
  const { call, tools } = ctx;
  const info: ShopInfo = {};

  await step(steps, 'read shop', 'shopify_get_shop', async () => {
    const shop = await call<{ myshopifyDomain?: string; currencyCode?: string }>('shopify_get_shop', {});
    return `${shop.myshopifyDomain ?? 'shop'} (${shop.currencyCode ?? '?'})`;
  });

  await step(steps, 'list locations', 'shopify_list_locations', async () => {
    const listed = await call<{ locations: Array<{ id: string; isActive?: boolean }> }>('shopify_list_locations', {
      first: 10,
    });
    info.locationId = listed.locations[0]?.id;
    info.secondLocationId = listed.locations[1]?.id;
    return `${listed.locations.length} locations`;
  });

  if (info.locationId) {
    const id = info.locationId;
    await step(steps, 'read location', 'shopify_get_location', () =>
      call('shopify_get_location', { id }).then(() => {}),
    );
  } else {
    steps.push(
      await probe(call, tools, 'read location (probe)', 'shopify_get_location', { id: syntheticGid('Location') }),
    );
  }

  await step(steps, 'list publications', 'shopify_list_publications', async () => {
    const listed = await call<{ publications: Array<{ id: string }> }>('shopify_list_publications', { first: 5 });
    info.publicationId = listed.publications[0]?.id;
    return `${listed.publications.length} publications`;
  });

  steps.push(
    ...(await runReadBatch(
      call,
      [
        ['shopify_list_products', { first: 5 }],
        ['shopify_list_collections', { first: 5 }],
        ['shopify_list_customers', { first: 5 }],
        ['shopify_list_orders', { first: 5 }],
        ['shopify_list_draft_orders', { first: 5 }],
        ['shopify_list_discounts', { first: 5 }],
        ['shopify_list_gift_cards', { first: 5 }],
        ['shopify_list_files', { first: 5 }],
        ['shopify_list_webhook_subscriptions', { first: 5 }],
        ['shopify_list_url_redirects', { first: 5 }],
        ['shopify_list_abandoned_checkouts', { first: 5 }],
        ['shopify_list_events', { first: 5 }],
        ['shopify_list_fulfillment_orders', { first: 5 }],
        ['shopify_list_metaobject_definitions', { first: 5 }],
        ['shopify_list_metafield_definitions', { owner_type: 'PRODUCT', first: 5 }],
        ['shopify_list_markets', { first: 5 }],
        ['shopify_list_companies', { first: 5 }],
      ],
      tools,
    )),
  );

  await step(steps, 'list customer segments', 'shopify_list_customer_segments', async () => {
    const listed = await call<{ segments: Array<{ id: string }> }>('shopify_list_customer_segments', { first: 5 });
    const segmentId = listed.segments[0]?.id;
    if (segmentId) {
      await call('shopify_get_customer_segment', { id: segmentId });
      return 'read first segment back';
    }
    return 'no segments';
  });
  // Covered via the lifecycle above when a segment exists; always probe so a
  // segment-less shop still exercises the read path.
  steps.push(
    await probe(call, tools, 'read customer segment (probe)', 'shopify_get_customer_segment', {
      id: syntheticGid('Segment'),
    }),
  );

  await step(steps, 'list markets', 'shopify_list_markets', async () => {
    const listed = await call<{ items: Array<{ id: string }> }>('shopify_list_markets', { first: 5 });
    const marketId = listed.items[0]?.id;
    if (marketId) {
      await call('shopify_get_market', { id: marketId });
      return 'read first market back';
    }
    return 'no markets';
  });

  await step(steps, 'list companies', 'shopify_list_companies', async () => {
    const listed = await call<{ companies: Array<{ id: string }> }>('shopify_list_companies', { first: 5 });
    const companyId = listed.companies[0]?.id;
    if (companyId) {
      await call('shopify_get_company', { id: companyId });
      return 'read first company back';
    }
    return 'no companies (B2B likely not enabled)';
  });
  steps.push(await probe(call, tools, 'read company (probe)', 'shopify_get_company', { id: syntheticGid('Company') }));
  steps.push(
    await probe(call, tools, 'update company (probe)', 'shopify_update_company', {
      companyId: syntheticGid('Company'),
      note: 'mastra smoke probe',
    }),
  );
  // Companies have no delete tool, so creating one would leak: exercise the
  // endpoint with a blank name Shopify must refuse.
  await expectRejected(
    ctx,
    steps,
    'create company (blank-name rejection)',
    'shopify_create_company',
    { company: { name: '' } },
    /blank|invalid|required|can.t be|cannot|not allowed|not enabled|unavailable|status=(400|402|403|404|409|422)/i,
  );

  return info;
}

async function runProductLifecycle(ctx: ScenarioContext, steps: ScenarioStep[], info: ShopInfo): Promise<void> {
  const { call, tools, runId, log } = ctx;
  const runTag = `mastra-smoke-${runId}`;
  const sku = `${runTag}-sku`;

  let productId: string | undefined;
  await step(steps, 'create draft product', 'shopify_create_product', async () => {
    const created = await call<{ id: string; status?: string }>('shopify_create_product', {
      title: `${runTag} product`,
      status: 'DRAFT',
      productType: 'Smoke Test',
      tags: [runTag],
      descriptionHtml: '<p>Created by the @mastra/connect smoke test; safe to delete.</p>',
    });
    productId = required(created.id, 'productCreate returned no product id');
    return created.id;
  });

  if (!productId) {
    steps.push(makeStep('product lifecycle', undefined, 'skip', 'product was not created'));
    return;
  }
  const id = productId;

  try {
    await step(steps, 'read product', 'shopify_get_product', () => call('shopify_get_product', { id }).then(() => {}));
    await step(steps, 'read product by identifier', 'shopify_get_product_by_identifier', () =>
      call('shopify_get_product_by_identifier', { id }).then(() => {}),
    );
    await step(steps, 'update product', 'shopify_update_product', async () => {
      const updated = await call<{ id?: string }>('shopify_update_product', {
        id,
        descriptionHtml: '<p>Updated by the smoke test.</p>',
      });
      ensure(updated.id === id, 'productUpdate did not return the updated product id');
    });
    await step(steps, 'add tags', 'shopify_tags_add', () =>
      call('shopify_tags_add', { id, tags: [`${runTag}-extra`] }).then(() => {}),
    );
    await step(steps, 'remove tags', 'shopify_tags_remove', () =>
      call('shopify_tags_remove', { id, tags: [`${runTag}-extra`] }).then(() => {}),
    );

    // Options and variants.
    let optionId: string | undefined;
    await step(steps, 'create product option', 'shopify_create_product_options', async () => {
      const created = await call<{ options: Array<{ id?: string; name?: string }> }>('shopify_create_product_options', {
        productId: id,
        options: [{ name: 'Size', values: [{ name: 'Small' }, { name: 'Medium' }] }],
        variantStrategy: 'LEAVE_AS_IS',
      });
      optionId = required(
        created.options.find(o => o.name === 'Size')?.id ?? created.options[0]?.id,
        'productOptionsCreate returned no option id',
      );
      return optionId;
    });
    if (optionId) {
      const oid = optionId;
      await step(steps, 'update product option', 'shopify_update_product_options', () =>
        call('shopify_update_product_options', {
          productId: id,
          options: [{ id: oid, valuesToAdd: [{ name: 'Large' }] }],
        }).then(() => {}),
      );
    } else {
      steps.push(
        await probe(call, tools, 'update product option (probe)', 'shopify_update_product_options', {
          productId: id,
          options: [{ id: syntheticGid('ProductOption'), name: 'Size' }],
        }),
      );
    }

    let variantId: string | undefined;
    await step(steps, 'create product variant', 'shopify_create_product_variants', async () => {
      const created = await call<{ productVariants: Array<{ id: string }> }>('shopify_create_product_variants', {
        productId: id,
        variants: [
          {
            price: '1.00',
            optionValues: optionId ? [{ name: 'Medium', optionId }] : undefined,
            inventoryItem: { sku },
          },
        ],
      });
      variantId = required(created.productVariants[0]?.id, 'productVariantsBulkCreate returned no variant id');
      return variantId;
    });
    if (variantId) {
      const vid = variantId;
      await step(steps, 'update product variant', 'shopify_update_product_variants', () =>
        call('shopify_update_product_variants', {
          productId: id,
          variants: [{ id: vid, price: '2.00' }],
        }).then(() => {}),
      );
    } else {
      steps.push(
        await probe(call, tools, 'update product variant (probe)', 'shopify_update_product_variants', {
          productId: id,
          variants: [{ id: syntheticGid('ProductVariant'), price: '2.00' }],
        }),
      );
    }

    // Inventory on the run's own variant.
    let inventoryItemId: string | undefined;
    if (info.locationId) {
      const locationId = info.locationId;
      await step(steps, 'find inventory level', 'shopify_list_inventory_levels', async () => {
        const listed = await call<{
          inventoryLevels: Array<{ id: string; inventoryItem: { id: string; sku?: string } }>;
        }>('shopify_list_inventory_levels', { locationId, first: 100, query: `sku:${sku}` });
        inventoryItemId = listed.inventoryLevels.find(level => level.inventoryItem.sku === sku)?.inventoryItem.id;
        return `${listed.inventoryLevels.length} levels`;
      });
    } else {
      steps.push(
        await probe(call, tools, 'list inventory levels (probe)', 'shopify_list_inventory_levels', {
          inventoryItemId: syntheticGid('InventoryItem'),
          first: 5,
        }),
      );
    }

    if (inventoryItemId && info.locationId) {
      const invId = inventoryItemId;
      const locationId = info.locationId;
      await step(steps, 'read inventory item', 'shopify_get_inventory_item', () =>
        call('shopify_get_inventory_item', { id: invId }).then(() => {}),
      );
      await step(steps, 'update inventory item', 'shopify_update_inventory_item', () =>
        call('shopify_update_inventory_item', { id: invId, cost: '0.50' }).then(() => {}),
      );
      await step(steps, 'set inventory quantity', 'shopify_set_inventory_quantities', () =>
        call('shopify_set_inventory_quantities', {
          name: 'available',
          reason: 'correction',
          quantities: [{ inventoryItemId: invId, locationId, quantity: 5 }],
        }).then(() => {}),
      );

      if (info.secondLocationId) {
        const secondLocation = info.secondLocationId;
        let inventoryLevelId: string | undefined;
        await step(
          steps,
          'activate inventory at second location',
          'shopify_activate_inventory_item_at_location',
          async () => {
            const activated = await call<{ inventoryLevel?: { id: string } }>(
              'shopify_activate_inventory_item_at_location',
              { inventoryItemId: invId, locationId: secondLocation, available: 0 },
            );
            inventoryLevelId = required(
              activated.inventoryLevel?.id,
              'inventoryActivate returned no inventory level id',
            );
            return inventoryLevelId;
          },
        );
        await step(steps, 'move inventory between locations', 'shopify_move_inventory_quantities', () =>
          call('shopify_move_inventory_quantities', {
            quantity: 1,
            fromLocationId: locationId,
            toLocationId: secondLocation,
            inventoryItemId: invId,
            reason: 'correction',
          }).then(() => {}),
        );
        await step(steps, 'move inventory back', 'shopify_move_inventory_quantities', () =>
          call('shopify_move_inventory_quantities', {
            quantity: 1,
            fromLocationId: secondLocation,
            toLocationId: locationId,
            inventoryItemId: invId,
            reason: 'correction',
          }).then(() => {}),
        );
        if (inventoryLevelId) {
          const levelId = inventoryLevelId;
          await step(
            steps,
            'deactivate inventory at second location',
            'shopify_deactivate_inventory_item_at_location',
            async () => {
              const result = await call<{ deactivated: boolean }>('shopify_deactivate_inventory_item_at_location', {
                inventory_level_id: levelId,
              });
              ensure(result.deactivated, 'inventoryDeactivate returned deactivated=false');
            },
          );
        } else {
          steps.push(
            await probe(
              call,
              tools,
              'deactivate inventory level (probe)',
              'shopify_deactivate_inventory_item_at_location',
              { inventory_level_id: syntheticGid('InventoryLevel') },
            ),
          );
        }
      } else {
        steps.push(
          await probe(
            call,
            tools,
            'activate inventory at location (probe: single-location shop)',
            'shopify_activate_inventory_item_at_location',
            { inventoryItemId: invId, locationId: syntheticGid('Location') },
          ),
        );
        steps.push(
          await probe(
            call,
            tools,
            'move inventory (probe: single-location shop)',
            'shopify_move_inventory_quantities',
            {
              quantity: 1,
              fromLocationId: locationId,
              toLocationId: syntheticGid('Location'),
              inventoryItemId: invId,
              reason: 'correction',
            },
          ),
        );
        steps.push(
          await probe(
            call,
            tools,
            'deactivate inventory level (probe: single-location shop)',
            'shopify_deactivate_inventory_item_at_location',
            { inventory_level_id: syntheticGid('InventoryLevel') },
          ),
        );
      }
    } else {
      steps.push(
        await probe(call, tools, 'read inventory item (probe)', 'shopify_get_inventory_item', {
          id: syntheticGid('InventoryItem'),
        }),
      );
      steps.push(
        await probe(call, tools, 'update inventory item (probe)', 'shopify_update_inventory_item', {
          id: syntheticGid('InventoryItem'),
          cost: '0.50',
        }),
      );
      steps.push(
        await probe(call, tools, 'set inventory quantity (probe)', 'shopify_set_inventory_quantities', {
          name: 'available',
          reason: 'correction',
          quantities: [
            { inventoryItemId: syntheticGid('InventoryItem'), locationId: syntheticGid('Location'), quantity: 1 },
          ],
        }),
      );
    }

    // Media on the run's own product, sourced from Shopify's demo CDN.
    let mediaId: string | undefined;
    await step(steps, 'create product media', 'shopify_create_product_media', async () => {
      const created = await call<{ media: Array<{ id?: string }> }>('shopify_create_product_media', {
        productId: id,
        media: [{ mediaContentType: 'IMAGE', originalSource: PLACEHOLDER_IMAGE, alt: runTag }],
      });
      mediaId = required(created.media[0]?.id, 'productCreateMedia returned no media id');
      return mediaId;
    });
    if (mediaId) {
      const mid = mediaId;
      await step(steps, 'update product media alt', 'shopify_update_product_media', () =>
        call('shopify_update_product_media', { productId: id, media: [{ id: mid, alt: `${runTag} updated` }] }).then(
          () => {},
        ),
      );
      await step(steps, 'delete product media', 'shopify_delete_product_media', async () => {
        const result = await call<{ deletedMediaIds?: string[]; deletedProductImageIds?: string[] }>(
          'shopify_delete_product_media',
          { productId: id, mediaIds: [mid] },
        );
        ensure(
          (result.deletedMediaIds?.length ?? 0) + (result.deletedProductImageIds?.length ?? 0) > 0,
          'productDeleteMedia deleted nothing',
        );
      });
    } else {
      steps.push(
        await probe(call, tools, 'update product media (probe)', 'shopify_update_product_media', {
          productId: id,
          media: [{ id: syntheticGid('MediaImage'), alt: runTag }],
        }),
      );
      steps.push(
        await probe(call, tools, 'delete product media (probe)', 'shopify_delete_product_media', {
          productId: id,
          mediaIds: [syntheticGid('MediaImage')],
        }),
      );
    }

    // Publishing — even of this run's DRAFT product — changes what a sales
    // channel can see, so by default both tools only ever probe synthetic ids
    // that cannot name a real resource or publication.
    // MASTRA_SMOKE_SHOPIFY_ALLOW_PUBLISH=1 opts a disposable development store
    // into publishing the run's own draft product on the first publication and
    // unpublishing it again.
    const allowPublish = process.env.MASTRA_SMOKE_SHOPIFY_ALLOW_PUBLISH === '1';
    if (allowPublish && info.publicationId) {
      const publicationId = info.publicationId;
      await step(steps, 'publish product to publication', 'shopify_publish_resource', async () => {
        const result = await call<{ resource?: { id?: string } | null }>('shopify_publish_resource', {
          id,
          input: [{ publicationId }],
        });
        required(result.resource, 'publishablePublish returned no resource');
      });
      await step(steps, 'unpublish product from publication', 'shopify_unpublish_resource', async () => {
        const result = await call<{ publishable?: { id?: string } | null }>('shopify_unpublish_resource', {
          id,
          input: [{ publicationId }],
        });
        required(result.publishable, 'publishableUnpublish returned no publishable');
      });
    } else {
      steps.push(
        makeStep(
          'publish gated',
          undefined,
          'skip',
          allowPublish
            ? 'no publication visible to the connection; publish tools run as synthetic probes'
            : 'MASTRA_SMOKE_SHOPIFY_ALLOW_PUBLISH!=1: publish tools run as synthetic probes',
        ),
      );
      steps.push(
        await probe(call, tools, 'publish resource (probe)', 'shopify_publish_resource', {
          id: syntheticGid('Product'),
          input: [{ publicationId: syntheticGid('Publication') }],
        }),
      );
      steps.push(
        await probe(call, tools, 'unpublish resource (probe)', 'shopify_unpublish_resource', {
          id: syntheticGid('Product'),
          input: [{ publicationId: syntheticGid('Publication') }],
        }),
      );
    }

    // Metafields on the run's own product.
    await runMetafields(ctx, steps, id);

    // Variant/option cleanup before the product goes away (also exercises the
    // delete tools on real records).
    if (variantId) {
      const vid = variantId;
      await step(steps, 'delete product variant', 'shopify_delete_product_variants', async () => {
        const result = await call<{ deleted_variant_ids: string[] }>('shopify_delete_product_variants', {
          product_id: id,
          variant_ids: [vid],
        });
        ensure(result.deleted_variant_ids.includes(vid), 'productVariantsBulkDelete did not delete the variant');
      });
    } else {
      steps.push(
        await probe(call, tools, 'delete product variant (probe)', 'shopify_delete_product_variants', {
          product_id: id,
          variant_ids: [syntheticGid('ProductVariant')],
        }),
      );
    }
    if (optionId) {
      const oid = optionId;
      await step(steps, 'delete product option', 'shopify_delete_product_options', async () => {
        const result = await call<{ deletedOptionsIds?: string[] }>('shopify_delete_product_options', {
          productId: id,
          options: [oid],
          strategy: 'POSITION',
        });
        ensure(result.deletedOptionsIds?.includes(oid), 'productOptionsDelete did not delete the option');
      });
    } else {
      steps.push(
        await probe(call, tools, 'delete product option (probe)', 'shopify_delete_product_options', {
          productId: id,
          options: [syntheticGid('ProductOption')],
        }),
      );
    }
  } finally {
    const deleted = await step(steps, 'delete product', 'shopify_delete_product', async () => {
      const result = await call<{ deletedProductId?: string }>('shopify_delete_product', { productId: id });
      required(result.deletedProductId, 'productDelete returned no deleted id — the product still exists');
    });
    if (!deleted) log.error(`leaked Shopify product ${id} (${runTag})`);
  }
}

async function runMetafields(ctx: ScenarioContext, steps: ScenarioStep[], productId: string): Promise<void> {
  const { call, runId, log } = ctx;
  const namespace = `msmoke_${runId}`;

  let definitionId: string | undefined;
  await step(steps, 'create metafield definition', 'shopify_create_metafield_definition', async () => {
    const created = await call<{ id: string }>('shopify_create_metafield_definition', {
      name: `mastra-smoke-${runId}`,
      ownerType: 'PRODUCT',
      namespace,
      key: 'note',
      type: 'single_line_text_field',
      description: 'Created by the @mastra/connect smoke test; safe to delete.',
    });
    definitionId = required(created.id, 'metafieldDefinitionCreate returned no definition id');
    return created.id;
  });

  try {
    if (definitionId) {
      const defId = definitionId;
      await step(steps, 'update metafield definition', 'shopify_update_metafield_definition', () =>
        call('shopify_update_metafield_definition', { id: defId, description: 'Updated by the smoke test.' }).then(
          () => {},
        ),
      );
    }
    await step(steps, 'set metafield on product', 'shopify_set_metafields', async () => {
      const result = await call<{ metafields?: Array<{ id?: string }> }>('shopify_set_metafields', {
        metafields: [{ ownerId: productId, namespace, key: 'note', type: 'single_line_text_field', value: 'hello' }],
      });
      ensure(result.metafields && result.metafields.length > 0, 'metafieldsSet returned no metafields');
    });
    await step(steps, 'delete metafield from product', 'shopify_delete_metafields', async () => {
      const result = await call<{ deletedMetafields?: Array<unknown> }>('shopify_delete_metafields', {
        metafields: [{ ownerId: productId, namespace, key: 'note' }],
      });
      ensure(result.deletedMetafields && result.deletedMetafields.length > 0, 'metafieldsDelete deleted nothing');
    });
  } finally {
    if (definitionId) {
      const defId = definitionId;
      const deleted = await step(
        steps,
        'delete metafield definition',
        'shopify_delete_metafield_definition',
        async () => {
          const result = await call<{ deletedDefinitionId?: string }>('shopify_delete_metafield_definition', {
            id: defId,
            deleteAllAssociatedMetafields: true,
          });
          required(result.deletedDefinitionId, 'metafieldDefinitionDelete returned no deleted id — it still exists');
        },
      );
      if (!deleted) log.error(`leaked Shopify metafield definition ${defId} (${namespace})`);
    }
  }
}

async function runMetaobjects(ctx: ScenarioContext, steps: ScenarioStep[]): Promise<void> {
  const { call, runId, log } = ctx;
  const type = `msmoke_${runId}`;
  const handle = `msmoke-${runId}`;

  let definitionId: string | undefined;
  await step(steps, 'create metaobject definition', 'shopify_create_metaobject_definition', async () => {
    const created = await call<{ id: string }>('shopify_create_metaobject_definition', {
      type,
      displayName: `mastra-smoke-${runId}`,
      fieldDefinitions: [{ name: 'Label', key: 'label', type: 'single_line_text_field' }],
    });
    definitionId = required(created.id, 'metaobjectDefinitionCreate returned no definition id');
    return created.id;
  });
  if (!definitionId) {
    steps.push(makeStep('metaobject lifecycle', undefined, 'skip', 'metaobject definition was not created'));
    return;
  }
  const defId = definitionId;

  try {
    await step(steps, 'update metaobject definition', 'shopify_update_metaobject_definition', () =>
      call('shopify_update_metaobject_definition', { id: defId, description: 'Updated by the smoke test.' }).then(
        () => {},
      ),
    );

    let metaobjectId: string | undefined;
    await step(steps, 'create metaobject', 'shopify_create_metaobject', async () => {
      const created = await call<{ id: string }>('shopify_create_metaobject', {
        type,
        handle,
        fields: [{ key: 'label', value: 'one' }],
      });
      metaobjectId = required(created.id, 'metaobjectCreate returned no metaobject id');
      return created.id;
    });

    if (metaobjectId) {
      const moId = metaobjectId;
      await step(steps, 'read metaobject', 'shopify_get_metaobject', () =>
        call('shopify_get_metaobject', { id: moId }).then(() => {}),
      );
      await step(steps, 'read metaobject by handle', 'shopify_get_metaobject_by_handle', () =>
        call('shopify_get_metaobject_by_handle', { type, handle }).then(() => {}),
      );
      await step(steps, 'update metaobject', 'shopify_update_metaobject', () =>
        call('shopify_update_metaobject', { id: moId, fields: [{ key: 'label', value: 'two' }] }).then(() => {}),
      );
      await step(steps, 'upsert metaobject', 'shopify_upsert_metaobject', async () => {
        const result = await call<{ id?: string }>('shopify_upsert_metaobject', {
          type,
          handle,
          fields: [{ key: 'label', value: 'three' }],
        });
        required(result.id, 'metaobjectUpsert returned no metaobject id');
      });
      await step(steps, 'list metaobjects of type', 'shopify_list_metaobjects', async () => {
        const listed = await call<{ items: Array<{ id: string }> }>('shopify_list_metaobjects', { type, first: 5 });
        return `${listed.items.length} metaobjects`;
      });
      const deleted = await step(steps, 'delete metaobject', 'shopify_delete_metaobject', async () => {
        const result = await call<{ deletedId?: string }>('shopify_delete_metaobject', { id: moId });
        required(result.deletedId, 'metaobjectDelete returned no deleted id — the metaobject still exists');
      });
      if (!deleted) log.error(`leaked Shopify metaobject ${moId} (${handle})`);
    }
  } finally {
    const deleted = await step(
      steps,
      'delete metaobject definition',
      'shopify_delete_metaobject_definition',
      async () => {
        const result = await call<{ deletedId?: string }>('shopify_delete_metaobject_definition', { id: defId });
        required(result.deletedId, 'metaobjectDefinitionDelete returned no deleted id — it still exists');
      },
    );
    if (!deleted) log.error(`leaked Shopify metaobject definition ${defId} (${type})`);
  }
}

async function runCollectionLifecycle(ctx: ScenarioContext, steps: ScenarioStep[]): Promise<void> {
  const { call, runId, log } = ctx;

  let collectionId: string | undefined;
  await step(steps, 'create collection', 'shopify_create_collection', async () => {
    const created = await call<{ id: string }>('shopify_create_collection', {
      title: `mastra-smoke-${runId} collection`,
      descriptionHtml: '<p>Created by the @mastra/connect smoke test; safe to delete.</p>',
    });
    collectionId = required(created.id, 'collectionCreate returned no collection id');
    return created.id;
  });
  if (!collectionId) return;
  const id = collectionId;

  try {
    await step(steps, 'read collection', 'shopify_get_collection', () =>
      call('shopify_get_collection', { collectionId: id }).then(() => {}),
    );
    await step(steps, 'update collection', 'shopify_update_collection', () =>
      call('shopify_update_collection', { id, descriptionHtml: '<p>Updated by the smoke test.</p>' }).then(() => {}),
    );
  } finally {
    const deleted = await step(steps, 'delete collection', 'shopify_delete_collection', async () => {
      const result = await call<{ deletedCollectionId?: string }>('shopify_delete_collection', { id });
      required(result.deletedCollectionId, 'collectionDelete returned no deleted id — the collection still exists');
    });
    if (!deleted) log.error(`leaked Shopify collection ${id} (mastra-smoke-${runId})`);
  }
}

async function runCustomerLifecycle(ctx: ScenarioContext, steps: ScenarioStep[]): Promise<void> {
  const { call, tools, runId, log } = ctx;
  const email = `mastra-smoke-${runId}@example.com`;

  const created = await step(steps, 'create customer', 'shopify_create_customer', async () => {
    const result = await call<{ success: boolean }>('shopify_create_customer', {
      firstName: 'Mastra',
      lastName: `Smoke ${runId}`,
      email,
      tags: [`mastra-smoke-${runId}`],
      note: 'Created by the @mastra/connect smoke test; safe to delete.',
    });
    ensure(result.success, 'customerCreate returned success=false');
  });

  let customerId: string | undefined;
  await step(steps, 'find customer by email', 'shopify_get_customer_by_identifier', async () => {
    const found = await call<{ id: string }>('shopify_get_customer_by_identifier', { email_address: email });
    customerId = found.id;
    return found.id;
  });

  if (!customerId) {
    if (created) log.error(`leaked Shopify customer ${email}: created but could not be found for cleanup`);
    steps.push(makeStep('customer lifecycle', undefined, 'skip', 'customer could not be resolved'));
    steps.push(
      await probe(call, tools, 'read customer (probe)', 'shopify_get_customer', { id: syntheticGid('Customer') }),
    );
    return;
  }
  const id = customerId;

  try {
    await step(steps, 'read customer', 'shopify_get_customer', () =>
      call('shopify_get_customer', { id }).then(() => {}),
    );
    await step(steps, 'update customer', 'shopify_update_customer', () =>
      call('shopify_update_customer', { id, note: 'Updated by the smoke test.' }).then(() => {}),
    );

    let addressId: string | undefined;
    await step(steps, 'create customer address', 'shopify_create_customer_address', async () => {
      const address = await call<{ id: string }>('shopify_create_customer_address', {
        customerId: id,
        address1: '1 Smoke Test Way',
        city: 'San Francisco',
        provinceCode: 'CA',
        countryCode: 'US',
        zip: '94105',
      });
      addressId = required(address.id, 'customerAddressCreate returned no address id');
      return address.id;
    });
    if (addressId) {
      const aid = addressId;
      await step(steps, 'update customer address', 'shopify_update_customer_address', () =>
        call('shopify_update_customer_address', { customerId: id, addressId: aid, city: 'Oakland' }).then(() => {}),
      );
      await step(steps, 'delete customer address', 'shopify_delete_customer_address', async () => {
        const result = await call<{ deleted_address_id?: string }>('shopify_delete_customer_address', {
          customer_id: id,
          address_id: aid,
        });
        required(result.deleted_address_id, 'customerAddressDelete returned no deleted id');
      });
    } else {
      steps.push(
        await probe(call, tools, 'update customer address (probe)', 'shopify_update_customer_address', {
          customerId: id,
          addressId: syntheticGid('MailingAddress'),
          city: 'Oakland',
        }),
      );
      steps.push(
        await probe(call, tools, 'delete customer address (probe)', 'shopify_delete_customer_address', {
          customer_id: id,
          address_id: syntheticGid('MailingAddress'),
        }),
      );
    }

    await step(steps, 'unsubscribe email marketing', 'shopify_set_customer_email_marketing_consent', () =>
      call('shopify_set_customer_email_marketing_consent', { customer_id: id, marketing_state: 'UNSUBSCRIBED' }).then(
        () => {},
      ),
    );
    // The run's customer has no phone number, so Shopify must refuse — that
    // still proves routing and error mapping without subscribing anyone.
    steps.push(
      await probe(
        call,
        tools,
        'sms consent on phoneless customer (probe)',
        'shopify_set_customer_sms_marketing_consent',
        {
          customerId: id,
          smsMarketingConsent: { marketingState: 'NOT_SUBSCRIBED', marketingOptInLevel: 'SINGLE_OPT_IN' },
        },
        /phone|not found|does not exist|status=(400|404|409|422)/i,
      ),
    );
    await step(steps, 'generate activation url', 'shopify_generate_customer_activation_url', () =>
      call('shopify_generate_customer_activation_url', { customerId: id }).then(() => {}),
    );
    // Inviting sends a real email, so it only ever runs against a synthetic id.
    steps.push(
      await probe(call, tools, 'send account invite (probe)', 'shopify_send_customer_account_invite', {
        customerId: syntheticGid('Customer'),
      }),
    );
  } finally {
    const deleted = await step(steps, 'delete customer', 'shopify_delete_customer', async () => {
      const result = await call<{ deleted: boolean }>('shopify_delete_customer', { customerId: id });
      ensure(result.deleted, 'customerDelete returned deleted=false — the customer still exists');
    });
    if (!deleted) log.error(`leaked Shopify customer ${id} (${email})`);
  }
}

async function runDraftOrdersAndOrders(
  ctx: ScenarioContext,
  steps: ScenarioStep[],
  allowOrders: boolean,
): Promise<void> {
  const { call, tools, runId, log } = ctx;
  const runTag = `mastra-smoke-${runId}`;
  const lineItems = [{ title: `${runTag} item`, quantity: 1, price: 1, requiresShipping: false, taxable: false }];

  await step(steps, 'calculate draft order', 'shopify_calculate_draft_order', () =>
    call('shopify_calculate_draft_order', { lineItems }).then(() => {}),
  );

  let draftId: string | undefined;
  await step(steps, 'create draft order', 'shopify_create_draft_order', async () => {
    const created = await call<{ id: string }>('shopify_create_draft_order', {
      lineItems,
      note: `Created by the @mastra/connect smoke test (${runTag}); safe to delete.`,
      tags: [runTag],
    });
    draftId = required(created.id, 'draftOrderCreate returned no draft order id');
    return created.id;
  });

  if (draftId) {
    const id = draftId;
    try {
      await step(steps, 'read draft order', 'shopify_get_draft_order', () =>
        call('shopify_get_draft_order', { id }).then(() => {}),
      );
      await step(steps, 'update draft order', 'shopify_update_draft_order', () =>
        call('shopify_update_draft_order', { id, input: { note: 'Updated by the smoke test.' } }).then(() => {}),
      );
    } finally {
      const deleted = await step(steps, 'delete draft order', 'shopify_delete_draft_order', async () => {
        const result = await call<{ deletedId?: string }>('shopify_delete_draft_order', { id });
        required(result.deletedId, 'draftOrderDelete returned no deleted id — the draft order still exists');
      });
      if (!deleted) log.error(`leaked Shopify draft order ${id} (${runTag})`);
    }
  }

  // Sending the invoice emails a real address, so it only probes a synthetic id.
  steps.push(
    await probe(call, tools, 'send draft order invoice (probe)', 'shopify_send_draft_order_invoice', {
      id: syntheticGid('DraftOrder'),
    }),
  );

  if (!allowOrders) {
    steps.push(
      makeStep(
        'order chain gated',
        undefined,
        'skip',
        'MASTRA_SMOKE_SHOPIFY_ALLOW_ORDERS!=1: orders cannot be deleted, so order tools run as synthetic probes',
      ),
    );
    steps.push(
      await probe(call, tools, 'complete draft order (probe)', 'shopify_complete_draft_order', {
        draftOrderId: syntheticGid('DraftOrder'),
      }),
    );
    const orderGid = syntheticGid('Order');
    steps.push(await probe(call, tools, 'read order (probe)', 'shopify_get_order', { id: orderGid }));
    steps.push(
      await probe(call, tools, 'read order by identifier (probe)', 'shopify_get_order_by_identifier', {
        id: orderGid,
      }),
    );
    steps.push(
      await probe(call, tools, 'update order (probe)', 'shopify_update_order', { id: orderGid, note: runTag }),
    );
    steps.push(
      await probe(call, tools, 'mark order paid (probe)', 'shopify_mark_order_as_paid', { orderId: orderGid }),
    );
    steps.push(await probe(call, tools, 'close order (probe)', 'shopify_close_order', { orderId: orderGid }));
    steps.push(await probe(call, tools, 'open order (probe)', 'shopify_open_order', { order_id: orderGid }));
    steps.push(
      await probe(call, tools, 'list order transactions (probe)', 'shopify_list_order_transactions', {
        orderId: orderGid,
      }),
    );
    steps.push(await probe(call, tools, 'list refunds (probe)', 'shopify_list_refunds', { order_id: orderGid }));
    steps.push(
      await probe(call, tools, 'calculate refund (probe)', 'shopify_calculate_refund', {
        orderId: orderGid,
        refundLineItems: [],
      }),
    );
    steps.push(
      await probe(call, tools, 'create refund (probe)', 'shopify_create_refund', {
        orderId: orderGid,
        note: runTag,
        notify: false,
        idempotencyKey: `${runTag}-refund`,
      }),
    );
    await runFulfillmentProbes(ctx, steps, undefined);
    return;
  }

  // ── Gated order chain: completes a second draft order into a real $1 order.
  let orderId: string | undefined;
  await step(steps, 'create draft order for completion', 'shopify_create_draft_order', async () => {
    const created = await call<{ id: string }>('shopify_create_draft_order', {
      lineItems,
      note: `Created by the @mastra/connect smoke test (${runTag}); refunded test order.`,
      tags: [runTag],
    });
    const completed = await call<{ orderId?: string }>('shopify_complete_draft_order', {
      draftOrderId: required(created.id, 'draftOrderCreate returned no draft order id'),
      paymentPending: true,
    });
    orderId = completed.orderId;
    return orderId;
  });
  steps.push(
    orderId
      ? makeStep('complete draft order', 'shopify_complete_draft_order', 'pass', orderId)
      : makeStep('complete draft order', 'shopify_complete_draft_order', 'fail', 'no orderId returned'),
  );
  if (!orderId) {
    await runFulfillmentProbes(ctx, steps, undefined);
    return;
  }
  const oid = orderId;
  log.info(`created run-tagged test order ${oid}; orders cannot be deleted via the API and it stays refunded`);

  let firstLineItemId: string | undefined;
  await step(steps, 'read order', 'shopify_get_order', async () => {
    const order = await call<{ lineItems: Array<{ id: string }> }>('shopify_get_order', { id: oid });
    firstLineItemId = order.lineItems[0]?.id;
  });
  await step(steps, 'read order by identifier', 'shopify_get_order_by_identifier', () =>
    call('shopify_get_order_by_identifier', { id: oid }).then(() => {}),
  );
  await step(steps, 'update order note', 'shopify_update_order', () =>
    call('shopify_update_order', { id: oid, note: `${runTag}: refunded smoke-test order, safe to ignore` }).then(
      () => {},
    ),
  );
  await step(steps, 'mark order as paid', 'shopify_mark_order_as_paid', () =>
    call('shopify_mark_order_as_paid', { orderId: oid }).then(() => {}),
  );

  await runFulfillmentProbes(ctx, steps, oid);

  await step(steps, 'close order', 'shopify_close_order', () =>
    call('shopify_close_order', { orderId: oid }).then(() => {}),
  );
  await step(steps, 'reopen order', 'shopify_open_order', () =>
    call('shopify_open_order', { order_id: oid }).then(() => {}),
  );
  await step(steps, 'list order transactions', 'shopify_list_order_transactions', () =>
    call('shopify_list_order_transactions', { orderId: oid }).then(() => {}),
  );
  await step(steps, 'calculate refund', 'shopify_calculate_refund', () =>
    call('shopify_calculate_refund', { orderId: oid, refundLineItems: [], suggestFullRefund: true }).then(() => {}),
  );
  await step(steps, 'refund order', 'shopify_create_refund', async () => {
    const result = await call<{ refund?: { id?: string } | null }>('shopify_create_refund', {
      orderId: oid,
      ...(firstLineItemId && {
        refundLineItems: [{ lineItemId: firstLineItemId, quantity: 1, restockType: 'NO_RESTOCK' }],
      }),
      note: `${runTag} cleanup refund`,
      notify: false,
      idempotencyKey: `${runTag}-refund`,
    });
    required(result.refund, 'refundCreate returned no refund');
  });
  await step(steps, 'list refunds', 'shopify_list_refunds', () =>
    call('shopify_list_refunds', { order_id: oid }).then(() => {}),
  );
}

/**
 * Fulfillment-order tools. With a real order (gated runs) the chain holds,
 * releases, fulfills, tracks, and cancels the order's own fulfillment order;
 * without one everything probes synthetic ids. The fulfillment-service
 * request/accept/reject/cancel handshake and cross-location move need a
 * third-party fulfillment service, so those always probe.
 */
async function runFulfillmentProbes(
  ctx: ScenarioContext,
  steps: ScenarioStep[],
  orderId: string | undefined,
): Promise<void> {
  const { call, tools, runId } = ctx;

  let fulfillmentOrderId: string | undefined;
  if (orderId) {
    await step(steps, 'find fulfillment order', 'shopify_list_fulfillment_orders', async () => {
      const listed = await call<{ items: Array<{ id: string; orderId: string }> }>('shopify_list_fulfillment_orders', {
        first: 50,
      });
      fulfillmentOrderId = listed.items.find(item => item.orderId === orderId)?.id;
      return fulfillmentOrderId ?? 'no fulfillment order for test order';
    });
  }

  if (fulfillmentOrderId) {
    const foId = fulfillmentOrderId;
    await step(steps, 'read fulfillment order', 'shopify_get_fulfillment_order', () =>
      call('shopify_get_fulfillment_order', { id: foId }).then(() => {}),
    );
    await step(steps, 'hold fulfillment order', 'shopify_hold_fulfillment_order', () =>
      call('shopify_hold_fulfillment_order', {
        fulfillmentOrderId: foId,
        hold: { reason: 'OTHER', reasonNotes: `mastra-smoke-${runId}`, notifyMerchant: false },
      }).then(() => {}),
    );
    await step(steps, 'release fulfillment hold', 'shopify_release_fulfillment_hold', () =>
      call('shopify_release_fulfillment_hold', { fulfillmentOrderId: foId }).then(() => {}),
    );

    let fulfillmentId: string | undefined;
    await step(steps, 'create fulfillment', 'shopify_create_fulfillment', async () => {
      const created = await call<{ id: string }>('shopify_create_fulfillment', {
        lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: foId }],
        notifyCustomer: false,
      });
      fulfillmentId = required(created.id, 'fulfillmentCreate returned no fulfillment id');
      return created.id;
    });
    if (fulfillmentId) {
      const fid = fulfillmentId;
      await step(steps, 'read fulfillment', 'shopify_get_fulfillment', () =>
        call('shopify_get_fulfillment', { id: fid }).then(() => {}),
      );
      await step(steps, 'update fulfillment tracking', 'shopify_update_fulfillment_tracking', () =>
        call('shopify_update_fulfillment_tracking', {
          fulfillmentId: fid,
          trackingNumber: `mastra-smoke-${runId}`,
          notifyCustomer: false,
        }).then(() => {}),
      );
      await step(steps, 'cancel fulfillment', 'shopify_cancel_fulfillment', () =>
        call('shopify_cancel_fulfillment', { fulfillmentId: fid }).then(() => {}),
      );
    } else {
      steps.push(
        await probe(call, tools, 'read fulfillment (probe)', 'shopify_get_fulfillment', {
          id: syntheticGid('Fulfillment'),
        }),
      );
      steps.push(
        await probe(call, tools, 'update fulfillment tracking (probe)', 'shopify_update_fulfillment_tracking', {
          fulfillmentId: syntheticGid('Fulfillment'),
          trackingNumber: `mastra-smoke-${runId}`,
          notifyCustomer: false,
        }),
      );
      steps.push(
        await probe(call, tools, 'cancel fulfillment (probe)', 'shopify_cancel_fulfillment', {
          fulfillmentId: syntheticGid('Fulfillment'),
        }),
      );
    }
  } else {
    const foGid = syntheticGid('FulfillmentOrder');
    steps.push(
      await probe(call, tools, 'read fulfillment order (probe)', 'shopify_get_fulfillment_order', { id: foGid }),
    );
    steps.push(
      await probe(call, tools, 'hold fulfillment order (probe)', 'shopify_hold_fulfillment_order', {
        fulfillmentOrderId: foGid,
        hold: { reason: 'OTHER', notifyMerchant: false },
      }),
    );
    steps.push(
      await probe(call, tools, 'release fulfillment hold (probe)', 'shopify_release_fulfillment_hold', {
        fulfillmentOrderId: foGid,
      }),
    );
    steps.push(
      await probe(call, tools, 'create fulfillment (probe)', 'shopify_create_fulfillment', {
        lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: foGid }],
        notifyCustomer: false,
      }),
    );
    steps.push(
      await probe(call, tools, 'read fulfillment (probe)', 'shopify_get_fulfillment', {
        id: syntheticGid('Fulfillment'),
      }),
    );
    steps.push(
      await probe(call, tools, 'update fulfillment tracking (probe)', 'shopify_update_fulfillment_tracking', {
        fulfillmentId: syntheticGid('Fulfillment'),
        trackingNumber: `mastra-smoke-${runId}`,
        notifyCustomer: false,
      }),
    );
    steps.push(
      await probe(call, tools, 'cancel fulfillment (probe)', 'shopify_cancel_fulfillment', {
        fulfillmentId: syntheticGid('Fulfillment'),
      }),
    );
  }

  // Third-party fulfillment-service handshake and cross-location moves —
  // always synthetic.
  steps.push(
    await probe(call, tools, 'submit fulfillment request (probe)', 'shopify_submit_fulfillment_request', {
      id: syntheticGid('FulfillmentOrder'),
    }),
  );
  steps.push(
    await probe(call, tools, 'accept fulfillment request (probe)', 'shopify_accept_fulfillment_request', {
      id: syntheticGid('FulfillmentOrder'),
    }),
  );
  steps.push(
    await probe(call, tools, 'reject fulfillment request (probe)', 'shopify_reject_fulfillment_request', {
      fulfillment_order_id: syntheticGid('FulfillmentOrder'),
    }),
  );
  steps.push(
    await probe(call, tools, 'cancel fulfillment request (probe)', 'shopify_cancel_fulfillment_request', {
      fulfillmentOrderId: syntheticGid('FulfillmentOrder'),
    }),
  );
  steps.push(
    await probe(call, tools, 'move fulfillment order (probe)', 'shopify_move_fulfillment_order', {
      fulfillmentOrderId: syntheticGid('FulfillmentOrder'),
      newLocationId: syntheticGid('Location'),
    }),
  );
  // Orders cannot be cancelled once refunded and the probe id never exists,
  // so cancel always probes.
  steps.push(
    await probe(call, tools, 'cancel order (probe)', 'shopify_cancel_order', {
      orderId: syntheticGid('Order'),
      reason: 'OTHER',
      refund: false,
      restock: false,
    }),
  );
}

/** Returns need a delivered fulfillment, which the smoke store never has. */
async function runReturnProbes(ctx: ScenarioContext, steps: ScenarioStep[]): Promise<void> {
  const { call, tools } = ctx;
  steps.push(
    await probe(call, tools, 'create return (probe)', 'shopify_create_return', {
      orderId: syntheticGid('Order'),
      returnLineItems: [{ fulfillmentLineItemId: syntheticGid('FulfillmentLineItem'), quantity: 1 }],
    }),
  );
  steps.push(await probe(call, tools, 'read return (probe)', 'shopify_get_return', { id: syntheticGid('Return') }));
  steps.push(
    await probe(call, tools, 'approve return (probe)', 'shopify_approve_return', {
      return_id: syntheticGid('Return'),
      notify_customer: false,
    }),
  );
  steps.push(
    await probe(call, tools, 'decline return (probe)', 'shopify_decline_return', {
      returnId: syntheticGid('Return'),
      declineReason: 'OTHER',
      notifyCustomer: false,
    }),
  );
  steps.push(
    await probe(call, tools, 'cancel return (probe)', 'shopify_cancel_return', { returnId: syntheticGid('Return') }),
  );
  steps.push(await probe(call, tools, 'close return (probe)', 'shopify_close_return', { id: syntheticGid('Return') }));
}

async function runDiscountLifecycles(
  ctx: ScenarioContext,
  steps: ScenarioStep[],
  allowActivation: boolean,
): Promise<void> {
  const { call, tools, runId, log } = ctx;
  const runTag = `mastra-smoke-${runId}`;
  // A start date a year out keeps every discount SCHEDULED (never applied to a
  // cart) through the create/update/deactivate steps. Activation is different:
  // discountCodeActivate and discountAutomaticActivate reset startsAt to NOW
  // (https://shopify.dev/docs/api/admin-graphql/latest/mutations/discountAutomaticActivate),
  // so activating a run-created automatic discount would put a live 10%-off on
  // every real cart until cleanup. Activation therefore probes synthetic ids
  // unless MASTRA_SMOKE_SHOPIFY_ALLOW_DISCOUNT_ACTIVATION=1 opts a disposable
  // development store in — and then it activates BEFORE deactivating, so the
  // discount ends the run inactive either way.
  const startsAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
  const codeDiscountIds: string[] = [];
  const automaticDiscountIds: string[] = [];

  if (!allowActivation) {
    steps.push(
      makeStep(
        'discount activation gated',
        undefined,
        'skip',
        'MASTRA_SMOKE_SHOPIFY_ALLOW_DISCOUNT_ACTIVATION!=1: activation resets startsAt to now, so activate tools run as synthetic probes',
      ),
    );
  }

  try {
    // Basic code discount: full activate/deactivate cycle.
    let basicId: string | undefined;
    await step(steps, 'create basic code discount', 'shopify_create_discount_code_basic', async () => {
      const created = await call<{ id: string }>('shopify_create_discount_code_basic', {
        title: `${runTag} basic`,
        code: `MSMOKE-${runId}`,
        startsAt,
        customerGets: { value: { percentage: 0.1 }, items: { all: true } },
        context: { all: 'ALL' },
        customerSelection: { all: true },
        combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: false },
        minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: '1.00' } },
      });
      basicId = required(created.id, 'discountCodeBasicCreate returned no discount id');
      codeDiscountIds.push(created.id);
      return created.id;
    });
    if (basicId) {
      const id = basicId;
      await step(steps, 'read discount', 'shopify_get_discount', () =>
        call('shopify_get_discount', { id }).then(() => {}),
      );
      await step(steps, 'update basic code discount', 'shopify_update_discount_code_basic', () =>
        call('shopify_update_discount_code_basic', {
          id,
          basicCodeDiscount: { title: `${runTag} basic updated` },
        }).then(() => {}),
      );
      if (allowActivation) {
        // Activate first (this resets startsAt to NOW), then deactivate so the
        // discount is inactive again before the delete in cleanup.
        await step(
          steps,
          'activate code discount (resets startsAt to now)',
          'shopify_activate_discount_code',
          async () => {
            const result = await call<{ activated: boolean }>('shopify_activate_discount_code', { id });
            ensure(result.activated, 'discountCodeActivate returned activated=false');
          },
        );
        await step(steps, 'deactivate code discount', 'shopify_deactivate_discount_code', () =>
          call('shopify_deactivate_discount_code', { discountNodeId: id }).then(() => {}),
        );
      } else {
        await step(steps, 'deactivate code discount', 'shopify_deactivate_discount_code', () =>
          call('shopify_deactivate_discount_code', { discountNodeId: id }).then(() => {}),
        );
        // Activation would reset startsAt to now and make the code redeemable,
        // so by default it only ever sees a synthetic id.
        steps.push(
          await probe(call, tools, 'activate code discount (probe)', 'shopify_activate_discount_code', {
            id: syntheticGid('DiscountCodeNode'),
          }),
        );
      }
    }

    // BxGy code discount.
    await step(steps, 'create bxgy code discount', 'shopify_create_discount_code_bxgy', async () => {
      const created = await call<{ codeDiscountNode?: { id?: string } | null }>('shopify_create_discount_code_bxgy', {
        title: `${runTag} bxgy`,
        code: `MSMOKEBXGY-${runId}`,
        startsAt,
        context: { all: 'true' },
        customerBuys: { items: { all: true }, value: { quantity: '2' } },
        customerGets: {
          items: { all: true },
          value: { discountOnQuantity: { effect: { percentage: 0.1 }, quantity: '1' } },
        },
      });
      const id = required(created.codeDiscountNode?.id, 'discountCodeBxgyCreate returned no discount id');
      codeDiscountIds.push(id);
      return id;
    });
    const bxgyId = codeDiscountIds[1];
    if (bxgyId) {
      await step(steps, 'update bxgy code discount', 'shopify_update_discount_code_bxgy', () =>
        call('shopify_update_discount_code_bxgy', {
          id: bxgyId,
          bxgyCodeDiscount: { title: `${runTag} bxgy updated` },
        }).then(() => {}),
      );
    }

    // Free-shipping code discount.
    let freeShippingId: string | undefined;
    await step(steps, 'create free shipping code discount', 'shopify_create_discount_code_free_shipping', async () => {
      const created = await call<{ codeDiscountNode?: { id?: string } | null }>(
        'shopify_create_discount_code_free_shipping',
        {
          title: `${runTag} freeship`,
          code: `MSMOKESHIP-${runId}`,
          startsAt,
          destination: { all: true },
          context: { all: 'ALL' },
          combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: false },
          minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: 1 } },
        },
      );
      freeShippingId = required(
        created.codeDiscountNode?.id ?? undefined,
        'discountCodeFreeShippingCreate returned no discount id',
      );
      codeDiscountIds.push(freeShippingId);
      return freeShippingId;
    });
    if (freeShippingId) {
      const id = freeShippingId;
      await step(steps, 'update free shipping code discount', 'shopify_update_discount_code_free_shipping', () =>
        call('shopify_update_discount_code_free_shipping', {
          id,
          freeShippingCodeDiscount: { title: `${runTag} freeship updated` },
        }).then(() => {}),
      );
    }

    // Automatic basic discount: full activate/deactivate cycle.
    let autoBasicId: string | undefined;
    await step(steps, 'create automatic discount', 'shopify_create_automatic_discount', async () => {
      const created = await call<{ id: string }>('shopify_create_automatic_discount', {
        title: `${runTag} auto`,
        startsAt,
        customerGets: { value: { percentage: 0.1 }, items: { all: true } },
      });
      autoBasicId = required(created.id, 'discountAutomaticBasicCreate returned no discount id');
      automaticDiscountIds.push(created.id);
      return created.id;
    });
    if (autoBasicId) {
      const id = autoBasicId;
      await step(steps, 'update automatic discount', 'shopify_update_automatic_discount', () =>
        call('shopify_update_automatic_discount', {
          id,
          automaticBasicDiscount: { title: `${runTag} auto updated` },
        }).then(() => {}),
      );
      if (allowActivation) {
        // Activate first (this resets startsAt to NOW, applying the discount to
        // every cart), then deactivate so it ends the run inactive.
        await step(
          steps,
          'activate automatic discount (resets startsAt to now)',
          'shopify_activate_automatic_discount',
          async () => {
            const result = await call<{ status?: string }>('shopify_activate_automatic_discount', { id });
            required(result.status, 'discountAutomaticActivate returned no status');
          },
        );
        await step(steps, 'deactivate automatic discount', 'shopify_deactivate_automatic_discount', () =>
          call('shopify_deactivate_automatic_discount', { discountNodeId: id }).then(() => {}),
        );
      } else {
        await step(steps, 'deactivate automatic discount', 'shopify_deactivate_automatic_discount', () =>
          call('shopify_deactivate_automatic_discount', { discountNodeId: id }).then(() => {}),
        );
        // Activation resets startsAt to now and would apply the discount to
        // every real cart, so by default it only ever sees a synthetic id.
        steps.push(
          await probe(call, tools, 'activate automatic discount (probe)', 'shopify_activate_automatic_discount', {
            id: syntheticGid('DiscountAutomaticNode'),
          }),
        );
      }
    }

    // Automatic BxGy discount.
    let autoBxgyId: string | undefined;
    await step(steps, 'create automatic bxgy discount', 'shopify_create_automatic_discount_bxgy', async () => {
      const created = await call<{ automaticDiscountNode?: { id: string } }>('shopify_create_automatic_discount_bxgy', {
        title: `${runTag} auto bxgy`,
        startsAt,
        customerBuys: { items: { all: true }, value: { quantity: '2' } },
        customerGets: {
          items: { all: true },
          value: { discountOnQuantity: { effect: { percentage: 0.1 }, quantity: '1' } },
        },
      });
      autoBxgyId = required(created.automaticDiscountNode?.id, 'discountAutomaticBxgyCreate returned no discount id');
      automaticDiscountIds.push(autoBxgyId);
      return autoBxgyId;
    });
    if (autoBxgyId) {
      const id = autoBxgyId;
      await step(steps, 'update automatic bxgy discount', 'shopify_update_automatic_discount_bxgy', () =>
        call('shopify_update_automatic_discount_bxgy', {
          id,
          automaticBxgyDiscount: { title: `${runTag} auto bxgy updated` },
        }).then(() => {}),
      );
    }

    // Automatic free-shipping discount.
    let autoShipId: string | undefined;
    await step(
      steps,
      'create automatic free shipping discount',
      'shopify_create_automatic_discount_free_shipping',
      async () => {
        const created = await call<{ automaticDiscountNode?: { id: string } }>(
          'shopify_create_automatic_discount_free_shipping',
          {
            title: `${runTag} auto freeship`,
            startsAt,
            destination: { all: true },
            context: { all: true },
            combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: false },
            minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: '1.00' } },
          },
        );
        autoShipId = required(
          created.automaticDiscountNode?.id,
          'discountAutomaticFreeShippingCreate returned no discount id',
        );
        automaticDiscountIds.push(autoShipId);
        return autoShipId;
      },
    );
    if (autoShipId) {
      const id = autoShipId;
      await step(
        steps,
        'update automatic free shipping discount',
        'shopify_update_automatic_discount_free_shipping',
        () =>
          call('shopify_update_automatic_discount_free_shipping', {
            id,
            freeShippingAutomaticDiscount: { title: `${runTag} auto freeship updated` },
          }).then(() => {}),
      );
    }
  } finally {
    for (const id of codeDiscountIds) {
      const deleted = await step(steps, 'delete code discount', 'shopify_delete_discount_code', async () => {
        const result = await call<{ deletedCodeDiscountId?: string }>('shopify_delete_discount_code', { id });
        required(result.deletedCodeDiscountId, 'discountCodeDelete returned no deleted id — the discount still exists');
      });
      if (!deleted) log.error(`leaked Shopify code discount ${id} (${runTag})`);
    }
    for (const id of automaticDiscountIds) {
      const deleted = await step(steps, 'delete automatic discount', 'shopify_delete_automatic_discount', async () => {
        const result = await call<{ success: boolean }>('shopify_delete_automatic_discount', { id });
        ensure(result.success, 'discountAutomaticDelete returned success=false — the discount still exists');
      });
      if (!deleted) log.error(`leaked Shopify automatic discount ${id} (${runTag})`);
    }
  }
}

async function runGiftCards(ctx: ScenarioContext, steps: ScenarioStep[], allowGiftCards: boolean): Promise<void> {
  const { call, tools, runId, log } = ctx;

  if (!allowGiftCards) {
    steps.push(
      makeStep(
        'gift cards gated',
        undefined,
        'skip',
        'MASTRA_SMOKE_SHOPIFY_ALLOW_GIFT_CARDS!=1: issuing a card creates a financial liability',
      ),
    );
    // A negative initial value must be refused — exercises the endpoint
    // without issuing a card.
    await expectRejected(
      ctx,
      steps,
      'create gift card (negative-value rejection)',
      'shopify_create_gift_card',
      { initialValue: '-1.00' },
      /greater than|positive|invalid|must be|status=(400|402|403|404|409|422)/i,
    );
    steps.push(
      await probe(call, tools, 'read gift card (probe)', 'shopify_get_gift_card', { id: syntheticGid('GiftCard') }),
    );
    steps.push(
      await probe(call, tools, 'update gift card (probe)', 'shopify_update_gift_card', {
        id: syntheticGid('GiftCard'),
        note: `mastra-smoke-${runId}`,
      }),
    );
    steps.push(
      await probe(call, tools, 'disable gift card (probe)', 'shopify_disable_gift_card', {
        id: syntheticGid('GiftCard'),
      }),
    );
    return;
  }

  let giftCardId: string | undefined;
  await step(steps, 'create $1 gift card', 'shopify_create_gift_card', async () => {
    const created = await call<{ giftCard?: { id: string } }>('shopify_create_gift_card', {
      initialValue: '1.00',
      note: `Created by the @mastra/connect smoke test (mastra-smoke-${runId}); disabled as cleanup.`,
    });
    giftCardId = required(created.giftCard?.id, 'giftCardCreate returned no gift card id');
    return giftCardId;
  });
  if (!giftCardId) return;
  const id = giftCardId;

  try {
    await step(steps, 'read gift card', 'shopify_get_gift_card', () =>
      call('shopify_get_gift_card', { id }).then(() => {}),
    );
    await step(steps, 'update gift card note', 'shopify_update_gift_card', () =>
      call('shopify_update_gift_card', { id, note: 'Updated by the smoke test.' }).then(() => {}),
    );
  } finally {
    const disabled = await step(steps, 'disable gift card (cleanup)', 'shopify_disable_gift_card', async () => {
      const result = await call<{ gift_card?: { id?: string } }>('shopify_disable_gift_card', { id });
      required(result.gift_card, 'giftCardDeactivate returned no gift card — it may still be enabled');
    });
    if (!disabled) log.error(`leaked ENABLED Shopify gift card ${id} (mastra-smoke-${runId}); disable it manually`);
  }
}

/** How the webhook lifecycle is gated for this run. */
interface WebhookGate {
  /** MASTRA_SMOKE_SHOPIFY_ALLOW_WEBHOOKS=1 — disposable-store opt-in. */
  allow: boolean;
  /** Parsed caller-controlled https callback endpoint, when valid. */
  callbackBase?: URL;
  /** Opted in, but the supplied callback URL is missing or not https. */
  misconfigured: boolean;
}

/**
 * Reads the webhook gate from the environment. Only an https endpoint the
 * operator explicitly supplied is ever used — the scenario never invents an
 * external callback (e.g. example.com), because Shopify would deliver real
 * shop-wide event payloads to a host nobody controls.
 */
function webhookGateFromEnv(env: NodeJS.ProcessEnv): WebhookGate {
  const allow = env.MASTRA_SMOKE_SHOPIFY_ALLOW_WEBHOOKS === '1';
  const raw = env.MASTRA_SMOKE_SHOPIFY_WEBHOOK_CALLBACK_URL;
  let callbackBase: URL | undefined;
  if (raw) {
    try {
      const url = new URL(raw);
      if (url.protocol === 'https:') callbackBase = url;
    } catch {
      // fall through: reported via `misconfigured`
    }
  }
  return { allow, callbackBase, misconfigured: allow && !callbackBase };
}

async function runFilesAndRedirectsAndWebhooks(
  ctx: ScenarioContext,
  steps: ScenarioStep[],
  webhooks: WebhookGate,
): Promise<void> {
  const { call, tools, runId, log } = ctx;
  const runTag = `mastra-smoke-${runId}`;

  await step(steps, 'create staged upload target', 'shopify_create_staged_upload', async () => {
    const result = await call<{ stagedTargets?: Array<unknown> }>('shopify_create_staged_upload', {
      uploads: [{ filename: `${runTag}.png`, mimeType: 'image/png', resource: 'IMAGE', httpMethod: 'PUT' }],
    });
    ensure(result.stagedTargets && result.stagedTargets.length > 0, 'stagedUploadsCreate returned no targets');
  });

  let fileId: string | undefined;
  await step(steps, 'create file from Shopify CDN image', 'shopify_create_file', async () => {
    const created = await call<{ files?: Array<unknown> }>('shopify_create_file', {
      files: [{ originalSource: PLACEHOLDER_IMAGE, alt: runTag, contentType: 'IMAGE', filename: `${runTag}.png` }],
    });
    fileId = required((created.files?.[0] as { id?: string } | undefined)?.id, 'fileCreate returned no file id');
    return fileId;
  });
  if (fileId) {
    const id = fileId;
    try {
      await step(steps, 'read file', 'shopify_get_file', () => call('shopify_get_file', { id }).then(() => {}));
      await step(steps, 'update file alt', 'shopify_update_file', () =>
        call('shopify_update_file', { files: [{ id, alt: `${runTag} updated` }] }).then(() => {}),
      );
    } finally {
      const deleted = await step(steps, 'delete file', 'shopify_delete_files', async () => {
        const result = await call<{ deletedFileIds?: string[] | null }>('shopify_delete_files', { fileIds: [id] });
        ensure(result.deletedFileIds?.includes(id), 'fileDelete did not delete the file — it still exists');
      });
      if (!deleted) log.error(`leaked Shopify file ${id} (${runTag})`);
    }
  } else {
    steps.push(await probe(call, tools, 'read file (probe)', 'shopify_get_file', { id: syntheticGid('MediaImage') }));
    steps.push(
      await probe(call, tools, 'update file (probe)', 'shopify_update_file', {
        files: [{ id: syntheticGid('MediaImage'), alt: runTag }],
      }),
    );
    steps.push(
      await probe(call, tools, 'delete files (probe)', 'shopify_delete_files', {
        fileIds: [syntheticGid('MediaImage')],
      }),
    );
  }

  let redirectId: string | undefined;
  await step(steps, 'create url redirect', 'shopify_create_url_redirect', async () => {
    const created = await call<{ urlRedirect?: { id: string } }>('shopify_create_url_redirect', {
      path: `/${runTag}`,
      target: '/',
    });
    redirectId = required(created.urlRedirect?.id, 'urlRedirectCreate returned no redirect id');
    return redirectId;
  });
  if (redirectId) {
    const id = redirectId;
    try {
      await step(steps, 'update url redirect', 'shopify_update_url_redirect', () =>
        call('shopify_update_url_redirect', { id, target: '/collections/all' }).then(() => {}),
      );
    } finally {
      const deleted = await step(steps, 'delete url redirect', 'shopify_delete_url_redirect', async () => {
        const result = await call<{ deletedUrlRedirectId?: string }>('shopify_delete_url_redirect', { id });
        required(result.deletedUrlRedirectId, 'urlRedirectDelete returned no deleted id — the redirect still exists');
      });
      if (!deleted) log.error(`leaked Shopify url redirect ${id} (/${runTag})`);
    }
  } else {
    steps.push(
      await probe(call, tools, 'update url redirect (probe)', 'shopify_update_url_redirect', {
        id: syntheticGid('UrlRedirect'),
        target: '/',
      }),
    );
    steps.push(
      await probe(call, tools, 'delete url redirect (probe)', 'shopify_delete_url_redirect', {
        id: syntheticGid('UrlRedirect'),
      }),
    );
  }

  // Registering a webhook subscription points Shopify's shop-wide event
  // delivery at an external HTTP endpoint: PRODUCTS_UPDATE fires for every
  // product on the connected store, not just this run's fixtures, so a
  // subscription pointed at a host nobody controls (e.g. example.com) would
  // deliver real store data to an uncontrolled endpoint. The lifecycle
  // therefore only runs when a disposable development store opts in with
  // MASTRA_SMOKE_SHOPIFY_ALLOW_WEBHOOKS=1 AND the caller supplies an https
  // endpoint they control in MASTRA_SMOKE_SHOPIFY_WEBHOOK_CALLBACK_URL. By
  // default the create tool is never called — not even with a synthetic
  // payload, since any accepted create registers a live external delivery —
  // and update/delete probe synthetic ids that cannot match a real record.
  const callbackBase = webhooks.callbackBase;
  if (webhooks.allow && callbackBase) {
    const callbackUrl = (suffix: string) => {
      const url = new URL(callbackBase);
      url.pathname = `${url.pathname.replace(/\/+$/, '')}/mastra-smoke/${runId}${suffix}`;
      return url.toString();
    };
    let webhookId: string | undefined;
    await step(steps, 'create webhook subscription', 'shopify_create_webhook_subscription', async () => {
      const created = await call<{ webhookSubscription?: { id?: string } }>('shopify_create_webhook_subscription', {
        topic: 'PRODUCTS_UPDATE',
        webhookSubscription: { callbackUrl: callbackUrl(''), format: 'JSON' },
      });
      webhookId = required(created.webhookSubscription?.id, 'webhookSubscriptionCreate returned no subscription id');
      return webhookId;
    });
    if (webhookId) {
      const id = webhookId;
      try {
        await step(steps, 'update webhook subscription', 'shopify_update_webhook_subscription', async () => {
          const updated = await call<{ webhookSubscription?: { id?: string } }>('shopify_update_webhook_subscription', {
            id,
            uri: callbackUrl('/updated'),
          });
          required(updated.webhookSubscription?.id, 'webhookSubscriptionUpdate returned no subscription');
        });
      } finally {
        const deleted = await step(
          steps,
          'delete webhook subscription',
          'shopify_delete_webhook_subscription',
          async () => {
            const result = await call<{ id?: string }>('shopify_delete_webhook_subscription', { id });
            required(result.id, 'webhookSubscriptionDelete returned no deleted id — the subscription still exists');
          },
        );
        if (!deleted) {
          log.error(
            `leaked Shopify webhook subscription ${id} (${runTag}); it delivers store events to ${callbackUrl('')}`,
          );
        }
      }
    } else {
      steps.push(
        await probe(call, tools, 'update webhook subscription (probe)', 'shopify_update_webhook_subscription', {
          id: syntheticGid('WebhookSubscription'),
          uri: callbackUrl('/probe'),
        }),
      );
      steps.push(
        await probe(call, tools, 'delete webhook subscription (probe)', 'shopify_delete_webhook_subscription', {
          id: syntheticGid('WebhookSubscription'),
        }),
      );
    }
  } else {
    if (webhooks.misconfigured) {
      // The operator opted in but the URL is unusable — surface a failure
      // rather than silently skipping a lifecycle they asked for.
      steps.push(
        makeStep(
          'webhook lifecycle',
          undefined,
          'fail',
          'MASTRA_SMOKE_SHOPIFY_ALLOW_WEBHOOKS=1 but MASTRA_SMOKE_SHOPIFY_WEBHOOK_CALLBACK_URL is not a valid https:// URL; no webhook was registered',
        ),
      );
    }
    log.info('webhook lifecycle gated off: no webhook subscription is registered');
    steps.push(
      makeStep(
        'create webhook subscription',
        'shopify_create_webhook_subscription',
        'skip',
        'webhook lifecycle gated: a subscription delivers shop-wide events to an external URL; set ' +
          'MASTRA_SMOKE_SHOPIFY_ALLOW_WEBHOOKS=1 and MASTRA_SMOKE_SHOPIFY_WEBHOOK_CALLBACK_URL to an https ' +
          'endpoint you control on a disposable development store',
      ),
    );
    steps.push(
      await probe(call, tools, 'update webhook subscription (probe)', 'shopify_update_webhook_subscription', {
        id: syntheticGid('WebhookSubscription'),
        uri: `https://localhost/mastra-smoke/${runId}`,
      }),
    );
    steps.push(
      await probe(call, tools, 'delete webhook subscription (probe)', 'shopify_delete_webhook_subscription', {
        id: syntheticGid('WebhookSubscription'),
      }),
    );
  }
}

async function runMarkets(ctx: ScenarioContext, steps: ScenarioStep[], allowMarkets: boolean): Promise<void> {
  const { call, tools, runId, log } = ctx;

  if (!allowMarkets) {
    steps.push(
      makeStep(
        'markets gated',
        undefined,
        'skip',
        "MASTRA_SMOKE_SHOPIFY_ALLOW_MARKETS!=1: markets change the store's selling configuration",
      ),
    );
    await expectRejected(
      ctx,
      steps,
      'create market (blank-name rejection)',
      'shopify_create_market',
      { name: '' },
      /blank|invalid|required|can.t be|cannot|must|status=(400|402|403|404|409|422)/i,
    );
    steps.push(await probe(call, tools, 'read market (probe)', 'shopify_get_market', { id: syntheticGid('Market') }));
    steps.push(
      await probe(call, tools, 'update market (probe)', 'shopify_update_market', {
        id: syntheticGid('Market'),
        name: `mastra-smoke-${runId}`,
      }),
    );
    steps.push(
      await probe(call, tools, 'delete market (probe)', 'shopify_delete_market', {
        market_id: syntheticGid('Market'),
      }),
    );
    return;
  }

  let marketId: string | undefined;
  await step(steps, 'create market', 'shopify_create_market', async () => {
    const created = await call<{ market?: { id: string } }>('shopify_create_market', {
      name: `mastra-smoke-${runId}`,
    });
    marketId = required(created.market?.id, 'marketCreate returned no market id');
    return marketId;
  });
  if (!marketId) return;
  const id = marketId;

  try {
    await step(steps, 'read market', 'shopify_get_market', () => call('shopify_get_market', { id }).then(() => {}));
    await step(steps, 'update market', 'shopify_update_market', () =>
      call('shopify_update_market', { id, name: `mastra-smoke-${runId} updated` }).then(() => {}),
    );
  } finally {
    const deleted = await step(steps, 'delete market', 'shopify_delete_market', async () => {
      const result = await call<{ success: boolean }>('shopify_delete_market', { market_id: id });
      ensure(result.success, 'marketDelete returned success=false — the market still exists');
    });
    if (!deleted) log.error(`leaked Shopify market ${id} (mastra-smoke-${runId})`);
  }
}

export const shopifyScenario: Scenario = {
  integrationId: 'shopify',
  summary:
    'shop/list reads; product+variant+inventory+media+metafield, collection, customer, draft order, discount, ' +
    'metaobject, file, and redirect lifecycles on run-tagged fixtures; gated order/gift-card/market/' +
    'discount-activation/publish/webhook chains; synthetic probes for order, fulfillment, return, activation, ' +
    'publish, and webhook tools that need undeletable resources or would go live by default; every mutation ' +
    'reply is checked for userErrors and the promised result',
  async run(outerCtx: ScenarioContext): Promise<ScenarioStep[]> {
    // Every call goes through the user-error check: Shopify mutations report
    // failures in HTTP-200 replies that the generated tools pass through.
    const ctx: ScenarioContext = { ...outerCtx, call: withUserErrorCheck(outerCtx.call) };
    const missing = requireTools(ctx.tools, SHOPIFY_TOOLS);
    if (missing) return [makeStep('preflight', undefined, 'skip', missing)];

    const allowOrders = process.env.MASTRA_SMOKE_SHOPIFY_ALLOW_ORDERS === '1';
    const allowGiftCards = process.env.MASTRA_SMOKE_SHOPIFY_ALLOW_GIFT_CARDS === '1';
    const allowMarkets = process.env.MASTRA_SMOKE_SHOPIFY_ALLOW_MARKETS === '1';
    const allowDiscountActivation = process.env.MASTRA_SMOKE_SHOPIFY_ALLOW_DISCOUNT_ACTIVATION === '1';
    const webhooks = webhookGateFromEnv(process.env);

    const steps: ScenarioStep[] = [];
    const info = await runShopReads(ctx, steps);
    await runProductLifecycle(ctx, steps, info);
    await runCollectionLifecycle(ctx, steps);
    await runMetaobjects(ctx, steps);
    await runCustomerLifecycle(ctx, steps);
    await runDraftOrdersAndOrders(ctx, steps, allowOrders);
    await runReturnProbes(ctx, steps);
    await runDiscountLifecycles(ctx, steps, allowDiscountActivation);
    await runGiftCards(ctx, steps, allowGiftCards);
    await runFilesAndRedirectsAndWebhooks(ctx, steps, webhooks);
    await runMarkets(ctx, steps, allowMarkets);
    return steps;
  },
};
