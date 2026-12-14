import type { Scenario, ScenarioStep } from '../scenario.js';
import { makeStep, errorMessage, requireTools, runReadBatch, probeTool } from '../scenario.js';

/**
 * Deep Salesforce scenario: org/metadata reads, SOQL/SOSL queries, a full
 * Account record lifecycle (create → read → update → upsert/read/update by
 * external id → composite read/batch/graph-PATCH → delete), and a Contact sObject-collection
 * lifecycle (create → update → upsert → delete). External-id tools use the
 * standard `Id` field so they run against the scenario's own runId-tagged
 * records instead of requiring a custom external-id field in the org.
 * `retrieve_query_more` needs a >2000-row query result, which a smoke run
 * cannot bootstrap, so it is probed with a well-formed but expired locator.
 */
/** Bounded JSON detail for a step so the report stays readable. */
function formatFailures(failures: unknown[]): string {
  try {
    return JSON.stringify(failures).slice(0, 300);
  } catch {
    return String(failures);
  }
}

export const salesforceScenario: Scenario = {
  integrationId: 'salesforce',
  summary: 'org reads + SOQL/SOSL + account CRUD + contact collection CRUD + composite requests',
  async run({ tools, runId, call, log }) {
    const steps: ScenarioStep[] = [];
    const missing = requireTools(tools, [
      'salesforce_create_record',
      'salesforce_get_record',
      'salesforce_update_record',
      'salesforce_delete_record',
      'salesforce_create_sobject_collection',
      'salesforce_delete_sobject_collection',
    ]);
    if (missing) {
      steps.push({ name: 'preflight', status: 'skip', detail: missing });
      return steps;
    }

    const tag = `mastra-smoke-${runId}`;

    steps.push(
      ...(await runReadBatch(
        call,
        [
          ['salesforce_list_available_resources', {}],
          ['salesforce_get_limits', {}],
          ['salesforce_get_current_user', {}],
          ['salesforce_describe_global', {}],
          ['salesforce_describe_sobject', { sObject: 'Account' }],
          ['salesforce_get_sobject_basic_info', { sObject: 'Account' }],
          ['salesforce_list_recent_items', { limit: 5 }],
          ['salesforce_query_records', { soql: 'SELECT Id, Name FROM Account LIMIT 5' }],
          ['salesforce_query_all_records', { query: 'SELECT Id, IsDeleted FROM Account LIMIT 5' }],
          ['salesforce_search_records', { q: `FIND {${tag}} IN NAME FIELDS RETURNING Account(Id, Name)` }],
          [
            'salesforce_parameterized_search_records',
            { query: 'mastra', sobjects: ['Account'], fields: ['Id', 'Name'], limit: 10 },
          ],
        ],
        tools,
      )),
    );

    // Quick actions: list them, then fetch defaults for the first one the org
    // actually has; fall back to probing a nonexistent action name.
    let quickActionName: string | undefined;
    if (tools['salesforce_list_quick_actions']) {
      try {
        const actions = await call<{ quickActions: Array<{ actionName: string }> }>(
          'salesforce_list_quick_actions',
          {},
        );
        quickActionName = actions.quickActions[0]?.actionName;
        steps.push(makeStep('list quick actions', 'salesforce_list_quick_actions', 'pass', quickActionName));
      } catch (error) {
        steps.push(makeStep('list quick actions', 'salesforce_list_quick_actions', 'fail', errorMessage(error)));
      }
    }
    if (quickActionName) {
      try {
        await call('salesforce_get_quick_action_defaults', { quickActionName });
        steps.push(makeStep('get quick action defaults', 'salesforce_get_quick_action_defaults', 'pass'));
      } catch (error) {
        steps.push(
          makeStep('get quick action defaults', 'salesforce_get_quick_action_defaults', 'fail', errorMessage(error)),
        );
      }
    } else {
      steps.push(
        await probeTool(call, tools, 'get quick action defaults (probe)', 'salesforce_get_quick_action_defaults', {
          quickActionName: `MastraSmokeMissing${runId.replace(/[^a-zA-Z0-9]/g, '')}`,
        }),
      );
    }

    // A nextRecordsUrl only exists for >2000-row query results, which a smoke
    // run can't bootstrap; a well-formed but expired locator proves routing.
    steps.push(
      await probeTool(call, tools, 'retrieve query more (probe)', 'salesforce_retrieve_query_more', {
        nextRecordsUrl: '/services/data/v63.0/query/01gD00000000000AAA-2000',
      }),
    );

    let accountId: string | undefined;
    const contactIds: string[] = [];
    try {
      const account = await call<{ id: string }>('salesforce_create_record', {
        sObject: 'Account',
        record: { Name: `${tag}-account` },
      });
      accountId = account.id;
      steps.push(makeStep('create account', 'salesforce_create_record', 'pass', accountId));
    } catch (error) {
      steps.push(makeStep('create account', 'salesforce_create_record', 'fail', errorMessage(error)));
      return steps;
    }

    try {
      try {
        await call('salesforce_get_record', { sObject: 'Account', recordId: accountId, fields: ['Id', 'Name'] });
        steps.push(makeStep('read account', 'salesforce_get_record', 'pass'));
      } catch (error) {
        steps.push(makeStep('read account', 'salesforce_get_record', 'fail', errorMessage(error)));
      }

      try {
        await call('salesforce_update_record', {
          sobject: 'Account',
          record_id: accountId,
          fields: { Name: `${tag}-account-renamed` },
        });
        steps.push(makeStep('update account', 'salesforce_update_record', 'pass'));
      } catch (error) {
        steps.push(makeStep('update account', 'salesforce_update_record', 'fail', errorMessage(error)));
      }

      // Salesforce accepts the standard `Id` field wherever an external-id
      // field is required, so these run against the runId-tagged account.
      if (tools['salesforce_upsert_record']) {
        try {
          await call('salesforce_upsert_record', {
            sObject: 'Account',
            external_id_field: 'Id',
            external_id: accountId,
            record_data: { Description: `${tag} upsert` },
          });
          steps.push(makeStep('upsert account by id', 'salesforce_upsert_record', 'pass'));
        } catch (error) {
          steps.push(makeStep('upsert account by id', 'salesforce_upsert_record', 'fail', errorMessage(error)));
        }
      }

      if (tools['salesforce_get_record_by_external_id']) {
        try {
          await call('salesforce_get_record_by_external_id', {
            sobject: 'Account',
            external_id_field: 'Id',
            external_id: accountId,
            fields: ['Id', 'Name'],
          });
          steps.push(makeStep('read account by external id', 'salesforce_get_record_by_external_id', 'pass'));
        } catch (error) {
          steps.push(
            makeStep(
              'read account by external id',
              'salesforce_get_record_by_external_id',
              'fail',
              errorMessage(error),
            ),
          );
        }
      }

      if (tools['salesforce_update_record_by_external_id']) {
        try {
          await call('salesforce_update_record_by_external_id', {
            sObject: 'Account',
            externalIdField: 'Id',
            externalId: accountId,
            fields: { Description: `${tag} updated by external id` },
          });
          steps.push(makeStep('update account by external id', 'salesforce_update_record_by_external_id', 'pass'));
        } catch (error) {
          steps.push(
            makeStep(
              'update account by external id',
              'salesforce_update_record_by_external_id',
              'fail',
              errorMessage(error),
            ),
          );
        }
      }

      if (tools['salesforce_composite_request']) {
        try {
          const composite = await call<{
            compositeResponse: Array<{ httpStatusCode: number; referenceId: string; body?: unknown }>;
          }>('salesforce_composite_request', {
            subrequests: [
              {
                method: 'GET',
                url: `/services/data/v59.0/sobjects/Account/${accountId}`,
                referenceId: 'readAccount',
              },
            ],
          });
          // The composite endpoint answers HTTP 200 even when subrequests fail;
          // success lives in each subresponse's httpStatusCode.
          const failedSubs = composite.compositeResponse.filter(sub => sub.httpStatusCode >= 300);
          if (composite.compositeResponse.length === 1 && failedSubs.length === 0) {
            steps.push(makeStep('composite request', 'salesforce_composite_request', 'pass'));
          } else {
            steps.push(
              makeStep(
                'composite request',
                'salesforce_composite_request',
                'fail',
                `expected 1 successful subresponse, got ${composite.compositeResponse.length} with ${failedSubs.length} failure(s): ${formatFailures(failedSubs)}`,
              ),
            );
          }
        } catch (error) {
          steps.push(makeStep('composite request', 'salesforce_composite_request', 'fail', errorMessage(error)));
        }
      }

      if (tools['salesforce_composite_batch_request']) {
        try {
          const batch = await call<{
            hasErrors: boolean;
            results: Array<{ statusCode: number; result?: unknown }>;
          }>('salesforce_composite_batch_request', {
            batchRequests: [
              { method: 'GET', url: 'v57.0/limits' },
              { method: 'GET', url: `v57.0/sobjects/Account/${accountId}` },
            ],
          });
          // Batch answers HTTP 200 with hasErrors + per-subrequest statusCodes.
          const failedSubs = batch.results.filter(sub => sub.statusCode >= 300);
          if (!batch.hasErrors && batch.results.length === 2 && failedSubs.length === 0) {
            steps.push(makeStep('composite batch request', 'salesforce_composite_batch_request', 'pass'));
          } else {
            steps.push(
              makeStep(
                'composite batch request',
                'salesforce_composite_batch_request',
                'fail',
                `hasErrors=${batch.hasErrors}, ${batch.results.length} result(s), failures: ${formatFailures(failedSubs)}`,
              ),
            );
          }
        } catch (error) {
          steps.push(
            makeStep('composite batch request', 'salesforce_composite_batch_request', 'fail', errorMessage(error)),
          );
        }
      }

      if (tools['salesforce_composite_graph_request']) {
        try {
          const graph = await call<{
            graphs: Array<{
              graphId: string;
              isSuccessful: boolean;
              graphResponse: { compositeResponse: Array<{ httpStatusCode: number; referenceId: string }> };
            }>;
          }>('salesforce_composite_graph_request', {
            graphs: [
              {
                graphId: 'smokeGraph',
                compositeRequest: [
                  {
                    method: 'PATCH',
                    url: `/services/data/v66.0/sobjects/Account/${accountId}`,
                    referenceId: 'patchAccount',
                    body: { Description: `${tag} composite graph patch` },
                  },
                ],
              },
            ],
          });
          // The graph endpoint answers HTTP 200 even when a graph rolls back;
          // success lives in isSuccessful + each subresponse's httpStatusCode.
          const failedGraphs = graph.graphs.filter(g => !g.isSuccessful);
          const failedSubs = graph.graphs.flatMap(g =>
            g.graphResponse.compositeResponse.filter(sub => sub.httpStatusCode >= 300),
          );
          if (graph.graphs.length === 1 && failedGraphs.length === 0 && failedSubs.length === 0) {
            steps.push(makeStep('composite graph request', 'salesforce_composite_graph_request', 'pass'));
          } else {
            steps.push(
              makeStep(
                'composite graph request',
                'salesforce_composite_graph_request',
                'fail',
                `expected 1 successful graph, got ${graph.graphs.length} with ${failedGraphs.length} unsuccessful graph(s) and ${failedSubs.length} failed subresponse(s): ${formatFailures(failedSubs.length > 0 ? failedSubs : failedGraphs)}`,
              ),
            );
          }
        } catch (error) {
          steps.push(
            makeStep('composite graph request', 'salesforce_composite_graph_request', 'fail', errorMessage(error)),
          );
        }
      }

      try {
        const created = await call<{ results: Array<{ id?: string; success: boolean }> }>(
          'salesforce_create_sobject_collection',
          {
            records: [
              { attributes: { type: 'Contact' }, LastName: `${tag}-contact-1` },
              { attributes: { type: 'Contact' }, LastName: `${tag}-contact-2` },
            ],
            allOrNone: true,
          },
        );
        for (const result of created.results) {
          if (result.success && result.id) contactIds.push(result.id);
        }
        if (contactIds.length === 2) {
          steps.push(makeStep('create contact collection', 'salesforce_create_sobject_collection', 'pass'));
        } else {
          steps.push(
            makeStep(
              'create contact collection',
              'salesforce_create_sobject_collection',
              'fail',
              `expected 2 created contacts, got ${contactIds.length}`,
            ),
          );
        }
      } catch (error) {
        steps.push(
          makeStep('create contact collection', 'salesforce_create_sobject_collection', 'fail', errorMessage(error)),
        );
      }

      if (contactIds.length > 0 && tools['salesforce_update_sobject_collection']) {
        try {
          const updated = await call<{
            results: Array<{ id?: string; success: boolean; errors?: unknown[] }>;
          }>('salesforce_update_sobject_collection', {
            records: contactIds.map(id => ({ attributes: { type: 'Contact' }, id, Title: `${tag} updated` })),
          });
          // The collection endpoint answers HTTP 200 even on per-record
          // failures; every requested contact must come back success=true.
          const updatedIds = new Set(updated.results.filter(r => r.success && r.id).map(r => r.id!));
          const notUpdated = contactIds.filter(id => !updatedIds.has(id));
          if (notUpdated.length === 0) {
            steps.push(makeStep('update contact collection', 'salesforce_update_sobject_collection', 'pass'));
          } else {
            steps.push(
              makeStep(
                'update contact collection',
                'salesforce_update_sobject_collection',
                'fail',
                `no successful result for contact(s) ${notUpdated.join(', ')}: ${formatFailures(updated.results)}`,
              ),
            );
          }
        } catch (error) {
          steps.push(
            makeStep('update contact collection', 'salesforce_update_sobject_collection', 'fail', errorMessage(error)),
          );
        }
      }

      if (contactIds.length > 0 && tools['salesforce_upsert_sobject_collection']) {
        try {
          const upserted = await call<{
            results: Array<{ id?: string; success: boolean; created?: boolean; errors?: unknown[] }>;
          }>('salesforce_upsert_sobject_collection', {
            version: 'v63.0',
            sobject: 'Contact',
            externalIdFieldName: 'Id',
            records: contactIds.map(id => ({ attributes: { type: 'Contact' }, Id: id, Department: tag })),
          });
          // Same per-record success contract as update: HTTP 200 is not enough.
          const upsertedIds = new Set(upserted.results.filter(r => r.success && r.id).map(r => r.id!));
          const notUpserted = contactIds.filter(id => !upsertedIds.has(id));
          if (notUpserted.length === 0) {
            steps.push(makeStep('upsert contact collection by id', 'salesforce_upsert_sobject_collection', 'pass'));
          } else {
            steps.push(
              makeStep(
                'upsert contact collection by id',
                'salesforce_upsert_sobject_collection',
                'fail',
                `no successful result for contact(s) ${notUpserted.join(', ')}: ${formatFailures(upserted.results)}`,
              ),
            );
          }
        } catch (error) {
          steps.push(
            makeStep(
              'upsert contact collection by id',
              'salesforce_upsert_sobject_collection',
              'fail',
              errorMessage(error),
            ),
          );
        }
      }
    } finally {
      if (contactIds.length > 0) {
        try {
          const deleted = await call<{ results: Array<{ id?: string; success: boolean }> }>(
            'salesforce_delete_sobject_collection',
            { sObjectName: 'Contact', ids: contactIds },
          );
          // HTTP 200 with an empty or partial results array means the delete
          // did NOT happen for every contact: require a success result per
          // requested id, otherwise treat the remainder as leaked.
          const deletedIds = new Set(deleted.results.filter(result => result.success && result.id).map(r => r.id!));
          const leaked = contactIds.filter(id => !deletedIds.has(id));
          if (leaked.length === 0) {
            steps.push(makeStep('delete contact collection', 'salesforce_delete_sobject_collection', 'pass'));
          } else {
            log.error(
              `salesforce smoke possibly leaked ${leaked.length} contact(s) tagged ${tag}: ${leaked.join(', ')}`,
              deleted.results,
            );
            steps.push(
              makeStep(
                'delete contact collection',
                'salesforce_delete_sobject_collection',
                'fail',
                `no successful delete result for contact(s) ${leaked.join(', ')} tagged ${tag}`,
              ),
            );
          }
        } catch (error) {
          log.error(
            `salesforce smoke possibly leaked contact(s) ${contactIds.join(', ')} tagged ${tag}: ${errorMessage(error)}`,
          );
          steps.push(
            makeStep('delete contact collection', 'salesforce_delete_sobject_collection', 'fail', errorMessage(error)),
          );
        }
      }

      try {
        await call('salesforce_delete_record', { sobject: 'Account', recordId: accountId });
        steps.push(makeStep('delete account', 'salesforce_delete_record', 'pass'));
      } catch (error) {
        log.error(`salesforce smoke leaked account ${accountId} tagged ${tag}: ${errorMessage(error)}`);
        steps.push(makeStep('delete account', 'salesforce_delete_record', 'fail', errorMessage(error)));
      }
    }

    return steps;
  },
};
