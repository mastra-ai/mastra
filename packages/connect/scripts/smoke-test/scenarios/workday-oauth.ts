import type { Scenario, ScenarioStep } from '../scenario.js';
import { makeStep, errorMessage, requireTools, probeTool } from '../scenario.js';

/**
 * Workday OAuth scenario (also accepts client-credentials connections): read-only walk of the HR directory
 * surface (workers, organizations, job requisitions, time off, WQL), chaining
 * ids discovered from list calls into the single-record reads.
 *
 * Workday has no sandbox-safe way to bootstrap records through this toolset,
 * and the only write (`submit_time_off_request`) files a real business
 * process that the toolset cannot cancel. By default that tool is exercised
 * with a synthetic, nonexistent worker id so the endpoint wiring is proven
 * without any chance of touching a real worker. A live submission requires
 * explicit sandbox opt-in:
 *
 *   MASTRA_SMOKE_WORKDAY_ALLOW_TIME_OFF=1
 *   MASTRA_SMOKE_WORKDAY_TIME_OFF_WORKER_ID=<sandbox worker id>
 *   MASTRA_SMOKE_WORKDAY_TIME_OFF_TYPE_ID=<sandbox time off type id>
 *
 * The submitted request must then be cancelled manually in the sandbox —
 * there is no cancel tool, so the scenario logs the leak loudly.
 */
export const workdayOauthScenario: Scenario = {
  integrationId: 'workday-oauth',
  summary: 'read-only HR directory walk + synthetic time-off probe',
  async run({ tools, runId, call, log }) {
    const steps: ScenarioStep[] = [];
    const missing = requireTools(tools, [
      'workday_oauth_list_workers',
      'workday_oauth_list_organizations',
      'workday_oauth_list_supervisory_organizations',
    ]);
    if (missing) {
      steps.push({ name: 'preflight', status: 'skip', detail: missing });
      return steps;
    }

    // A syntactically invalid Workday id (real ids are 32-char hex WIDs), so
    // probes against it can never resolve to a real record.
    const syntheticId = `mastra-smoke-${runId}-nonexistent`;

    // --- workers ---------------------------------------------------------
    let workerId: string | undefined;
    try {
      const workers = await call<{ items: Array<{ id: string }>; total?: number }>('workday_oauth_list_workers', {
        limit: 5,
      });
      workerId = workers.items[0]?.id;
      steps.push(makeStep('list workers', 'workday_oauth_list_workers', 'pass', `${workers.items.length} workers`));
    } catch (error) {
      steps.push(makeStep('list workers', 'workday_oauth_list_workers', 'fail', errorMessage(error)));
    }

    if (workerId) {
      try {
        await call('workday_oauth_get_worker', { worker_id: workerId });
        steps.push(makeStep('get worker', 'workday_oauth_get_worker', 'pass'));
      } catch (error) {
        steps.push(makeStep('get worker', 'workday_oauth_get_worker', 'fail', errorMessage(error)));
      }
    } else {
      steps.push(
        await probeTool(call, tools, 'get worker (synthetic id)', 'workday_oauth_get_worker', {
          worker_id: syntheticId,
        }),
      );
    }

    // Compensation data is domain-gated in many tenants; a 403 from the
    // provider is still a real answer, so let the natural result stand.
    if (workerId) {
      try {
        await call('workday_oauth_get_worker_compensation', { workerId });
        steps.push(makeStep('get worker compensation', 'workday_oauth_get_worker_compensation', 'pass'));
      } catch (error) {
        steps.push(
          makeStep('get worker compensation', 'workday_oauth_get_worker_compensation', 'fail', errorMessage(error)),
        );
      }
    } else {
      steps.push(
        await probeTool(
          call,
          tools,
          'get worker compensation (synthetic id)',
          'workday_oauth_get_worker_compensation',
          {
            workerId: syntheticId,
          },
        ),
      );
    }

    if (workerId) {
      try {
        await call('workday_oauth_list_worker_absence_balances', { workerId });
        steps.push(makeStep('list absence balances', 'workday_oauth_list_worker_absence_balances', 'pass'));
      } catch (error) {
        steps.push(
          makeStep('list absence balances', 'workday_oauth_list_worker_absence_balances', 'fail', errorMessage(error)),
        );
      }
    } else {
      steps.push(
        await probeTool(
          call,
          tools,
          'list absence balances (synthetic id)',
          'workday_oauth_list_worker_absence_balances',
          { workerId: syntheticId },
        ),
      );
    }

    let timeOffDetailId: string | undefined;
    let timeOffWorkerId: string | undefined;
    if (workerId) {
      try {
        const timeOff = await call<{ items: Array<{ id: string; workerId: string }> }>(
          'workday_oauth_list_worker_time_off',
          { workerId, limit: 5 },
        );
        timeOffDetailId = timeOff.items[0]?.id;
        timeOffWorkerId = timeOff.items[0]?.workerId;
        steps.push(
          makeStep(
            'list worker time off',
            'workday_oauth_list_worker_time_off',
            'pass',
            `${timeOff.items.length} entries`,
          ),
        );
      } catch (error) {
        steps.push(makeStep('list worker time off', 'workday_oauth_list_worker_time_off', 'fail', errorMessage(error)));
      }
    } else {
      steps.push(
        await probeTool(call, tools, 'list worker time off (synthetic id)', 'workday_oauth_list_worker_time_off', {
          workerId: syntheticId,
        }),
      );
    }

    if (timeOffDetailId && timeOffWorkerId) {
      try {
        await call('workday_oauth_get_time_off_detail', { workerId: timeOffWorkerId, timeOffDetailId });
        steps.push(makeStep('get time off detail', 'workday_oauth_get_time_off_detail', 'pass'));
      } catch (error) {
        steps.push(makeStep('get time off detail', 'workday_oauth_get_time_off_detail', 'fail', errorMessage(error)));
      }
    } else {
      steps.push(
        await probeTool(call, tools, 'get time off detail (synthetic id)', 'workday_oauth_get_time_off_detail', {
          workerId: workerId ?? syntheticId,
          timeOffDetailId: syntheticId,
        }),
      );
    }

    // --- organizations ---------------------------------------------------
    let organizationId: string | undefined;
    try {
      const orgs = await call<{ organizations: Array<Record<string, unknown>> }>('workday_oauth_list_organizations', {
        limit: 5,
      });
      const first = orgs.organizations[0]?.['id'];
      if (typeof first === 'string') organizationId = first;
      steps.push(
        makeStep('list organizations', 'workday_oauth_list_organizations', 'pass', `${orgs.organizations.length} orgs`),
      );
    } catch (error) {
      steps.push(makeStep('list organizations', 'workday_oauth_list_organizations', 'fail', errorMessage(error)));
    }

    if (organizationId) {
      try {
        await call('workday_oauth_get_organization', { id: organizationId });
        steps.push(makeStep('get organization', 'workday_oauth_get_organization', 'pass'));
      } catch (error) {
        steps.push(makeStep('get organization', 'workday_oauth_get_organization', 'fail', errorMessage(error)));
      }
    } else {
      steps.push(
        await probeTool(call, tools, 'get organization (synthetic id)', 'workday_oauth_get_organization', {
          id: syntheticId,
        }),
      );
    }

    let supervisoryOrgId: string | undefined;
    try {
      const supOrgs = await call<{ items: Array<{ id?: string | null }> }>(
        'workday_oauth_list_supervisory_organizations',
        { limit: 5 },
      );
      supervisoryOrgId = supOrgs.items.find(item => typeof item.id === 'string' && item.id.length > 0)?.id ?? undefined;
      steps.push(
        makeStep(
          'list supervisory organizations',
          'workday_oauth_list_supervisory_organizations',
          'pass',
          `${supOrgs.items.length} orgs`,
        ),
      );
    } catch (error) {
      steps.push(
        makeStep(
          'list supervisory organizations',
          'workday_oauth_list_supervisory_organizations',
          'fail',
          errorMessage(error),
        ),
      );
    }

    if (supervisoryOrgId) {
      try {
        await call('workday_oauth_get_supervisory_organization', { id: supervisoryOrgId });
        steps.push(makeStep('get supervisory organization', 'workday_oauth_get_supervisory_organization', 'pass'));
      } catch (error) {
        steps.push(
          makeStep(
            'get supervisory organization',
            'workday_oauth_get_supervisory_organization',
            'fail',
            errorMessage(error),
          ),
        );
      }
    } else {
      steps.push(
        await probeTool(
          call,
          tools,
          'get supervisory organization (synthetic id)',
          'workday_oauth_get_supervisory_organization',
          { id: syntheticId },
        ),
      );
    }

    // --- recruiting ------------------------------------------------------
    let jobRequisitionId: string | undefined;
    try {
      const reqs = await call<{ items: Array<{ id: string }> }>('workday_oauth_list_job_requisitions', { limit: 5 });
      jobRequisitionId = reqs.items[0]?.id;
      steps.push(
        makeStep(
          'list job requisitions',
          'workday_oauth_list_job_requisitions',
          'pass',
          `${reqs.items.length} postings`,
        ),
      );
    } catch (error) {
      steps.push(makeStep('list job requisitions', 'workday_oauth_list_job_requisitions', 'fail', errorMessage(error)));
    }

    if (jobRequisitionId) {
      try {
        await call('workday_oauth_get_job_requisition', { id: jobRequisitionId });
        steps.push(makeStep('get job requisition', 'workday_oauth_get_job_requisition', 'pass'));
      } catch (error) {
        steps.push(makeStep('get job requisition', 'workday_oauth_get_job_requisition', 'fail', errorMessage(error)));
      }
    } else {
      steps.push(
        await probeTool(call, tools, 'get job requisition (synthetic id)', 'workday_oauth_get_job_requisition', {
          id: syntheticId,
        }),
      );
    }

    // --- WQL + custom objects -------------------------------------------
    try {
      const wql = await call<{ total: number; rows: Array<Record<string, unknown>> }>(
        'workday_oauth_execute_wql_query',
        {
          query: 'SELECT workdayID FROM allWorkers',
          limit: 5,
        },
      );
      steps.push(makeStep('execute WQL query', 'workday_oauth_execute_wql_query', 'pass', `${wql.rows.length} rows`));
    } catch (error) {
      steps.push(makeStep('execute WQL query', 'workday_oauth_execute_wql_query', 'fail', errorMessage(error)));
    }

    // There is no list endpoint for custom object definitions, so a real id
    // cannot be discovered through the toolset. Allow operators to pin one.
    const customObjectId = process.env.MASTRA_SMOKE_WORKDAY_CUSTOM_OBJECT_ID?.trim();
    if (customObjectId) {
      try {
        await call('workday_oauth_get_custom_object_definition', { id: customObjectId });
        steps.push(makeStep('get custom object definition', 'workday_oauth_get_custom_object_definition', 'pass'));
      } catch (error) {
        steps.push(
          makeStep(
            'get custom object definition',
            'workday_oauth_get_custom_object_definition',
            'fail',
            errorMessage(error),
          ),
        );
      }
    } else {
      steps.push(
        await probeTool(
          call,
          tools,
          'get custom object definition (synthetic id)',
          'workday_oauth_get_custom_object_definition',
          { id: syntheticId },
        ),
      );
    }

    // --- time-off submission (the only write) ----------------------------
    const allowTimeOff = process.env.MASTRA_SMOKE_WORKDAY_ALLOW_TIME_OFF === '1';
    const timeOffWorker = process.env.MASTRA_SMOKE_WORKDAY_TIME_OFF_WORKER_ID?.trim();
    const timeOffType = process.env.MASTRA_SMOKE_WORKDAY_TIME_OFF_TYPE_ID?.trim();
    if (allowTimeOff && timeOffWorker && timeOffType) {
      const start = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      try {
        const submitted = await call<{ id: string; descriptor?: string; status?: string }>(
          'workday_oauth_submit_time_off_request',
          {
            worker_id: timeOffWorker,
            time_off_type_id: timeOffType,
            start_date: start,
            end_date: start,
            daily_quantity: 1,
            comment: `mastra-smoke-${runId} — cancel me`,
          },
        );
        steps.push(
          makeStep(
            'submit time off request',
            'workday_oauth_submit_time_off_request',
            'pass',
            `business process ${submitted.id}`,
          ),
        );
        log.error(
          `workday-cc smoke leak: time-off request submitted for worker ${timeOffWorker} — ` +
            `business process id ${submitted.id}${submitted.descriptor ? ` (${submitted.descriptor})` : ''}, ` +
            `status ${submitted.status ?? 'unknown'}, comment mastra-smoke-${runId}; ` +
            'no cancel tool exists in this toolset — cancel it manually in the sandbox tenant.',
        );
        steps.push(
          makeStep(
            'cancel time off request',
            undefined,
            'skip',
            `no cancel tool in toolset; cancel business process ${submitted.id} manually in sandbox`,
          ),
        );
      } catch (error) {
        steps.push(
          makeStep('submit time off request', 'workday_oauth_submit_time_off_request', 'fail', errorMessage(error)),
        );
      }
    } else {
      // Synthetic probe: the worker id is not a valid WID, so Workday rejects
      // the request before any business process is created.
      steps.push(
        await probeTool(
          call,
          tools,
          'submit time off request (synthetic probe)',
          'workday_oauth_submit_time_off_request',
          {
            worker_id: syntheticId,
            time_off_type_id: syntheticId,
            start_date: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
            end_date: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
          },
        ),
      );
    }

    return steps;
  },
};
