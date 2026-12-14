import type { Scenario, ScenarioStep } from '../scenario.js';
import { makeStep, errorMessage, requireTools, runReadBatch, probeTool } from '../scenario.js';

/**
 * Deep Gong scenario: every read tool against live data, meaningful chained
 * reads (workspaces → workspace, users → user/tasks/stats), synthetic-id
 * probes for writes that provably cannot touch real records, and an explicit
 * disposable-sandbox opt-in for everything else.
 *
 * Safety model, in order:
 * - Reads and stats always run.
 * - Write probes that only reference `syntheticId` always run. The id is a
 *   20-digit number and Gong ids are 64-bit integers (max 20 digits starting
 *   with 18...), so `99999999999999999999 > 2^64-1` can never name a real
 *   record: the live API must reject the request, which still proves routing,
 *   auth, serialization, and response handling.
 * - Everything whose default input is NOT provably a no-op — data-privacy
 *   erasure, account-wide integration settings, call/CRM uploads, digital
 *   interaction events, and the create-then-delete meeting/CRM-integration
 *   lifecycles (their fixtures depend on Gong-side validation we don't own) —
 *   runs only when MASTRA_SMOKE_GONG_DISPOSABLE_SANDBOX=1. That flag asserts
 *   the connected Gong account is a disposable test sandbox whose data may be
 *   mutated or erased. Without it those steps are reported as `skip` (never
 *   `pass`) and logged.
 *
 * Gong quirks this scenario works with rather than around:
 * - Several list/fetch endpoints return HTTP 404 ("No calls found...") for an
 *   empty result window, so call-data reads go through probeTool and accept a
 *   404 as proof the endpoint was exercised.
 * - gong_ask_entity is beta-gated; accounts without it get HTTP 405, which
 *   the generated tool surfaces as a typed `feature_not_available` error
 *   (the upstream template's canned "answer" is adapted away). The probe
 *   accepts that typed error as the endpoint being exercised.
 */
export const gongScenario: Scenario = {
  integrationId: 'gong',
  summary:
    'full read surface + chained workspace/user reads + synthetic-id write probes; erasure/settings/upload/lifecycle writes behind MASTRA_SMOKE_GONG_DISPOSABLE_SANDBOX=1',
  async run({ tools, runId, call, log }) {
    const steps: ScenarioStep[] = [];
    const missing = requireTools(tools, ['gong_list_workspaces', 'gong_list_users']);
    if (missing) {
      steps.push({ name: 'preflight', status: 'skip', detail: missing });
      return steps;
    }

    // Opt-in gate for writes that could persist, mutate, or erase data on the
    // connected account. Setting it asserts the account is a DISPOSABLE test
    // sandbox: no real calls, users, CRM data, or retention obligations.
    const sandbox = process.env.MASTRA_SMOKE_GONG_DISPOSABLE_SANDBOX === '1';
    const gated = (name: string, toolId: string, why: string): ScenarioStep => {
      log.warn(
        `SKIP ${toolId}: ${why}. Set MASTRA_SMOKE_GONG_DISPOSABLE_SANDBOX=1 against a disposable Gong sandbox to exercise it.`,
      );
      return makeStep(name, toolId, 'skip', `${why}; requires MASTRA_SMOKE_GONG_DISPOSABLE_SANDBOX=1`);
    };

    const now = new Date();
    const nowIso = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
    const monthAgoIso = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const today = nowIso.slice(0, 10);
    const monthAgoDate = monthAgoIso.slice(0, 10);
    // Numeric like every real Gong id, but provably outside the id space:
    // Gong ids are 64-bit integers and this 20-digit value exceeds 2^64-1,
    // so no real record can ever carry it.
    const syntheticId = '99999999999999999999';
    // .invalid is reserved (RFC 2606): never routable, never a Gong user.
    const smokeEmail = `mastra-smoke-${runId}@example.invalid`;
    // Reserved fictional +1-500-555-01xx range; matches the E.164 input regex.
    // Fictional does not mean absent — stored records could still reference
    // it — so it is only ever ERASED under the sandbox opt-in (reads are fine).
    const smokePhone = '+15005550100';

    // ---- Anchor reads: workspaces and users seed the chained reads below.
    let workspaceId: string | undefined;
    try {
      const result = await call<{ workspaces?: Array<{ id: string }> | null }>('gong_list_workspaces', {});
      workspaceId = result.workspaces?.[0]?.id;
      steps.push(
        makeStep('list workspaces', 'gong_list_workspaces', 'pass', `${result.workspaces?.length ?? 0} workspaces`),
      );
    } catch (error) {
      steps.push(makeStep('list workspaces', 'gong_list_workspaces', 'fail', errorMessage(error)));
    }

    let userId: string | undefined;
    try {
      const result = await call<{ users?: Array<{ id: string }> | null }>('gong_list_users', {});
      userId = result.users?.[0]?.id;
      steps.push(makeStep('list users', 'gong_list_users', 'pass', `${result.users?.length ?? 0} users`));
    } catch (error) {
      steps.push(makeStep('list users', 'gong_list_users', 'fail', errorMessage(error)));
    }

    // ---- Plain reads that take no live resource ids.
    steps.push(
      ...(await runReadBatch(
        call,
        [
          ['gong_list_call_outcomes', {}],
          ['gong_list_trackers', {}],
          ['gong_list_scorecards', {}],
          ['gong_list_library_folders', {}],
          ['gong_get_integration_settings', {}],
          ['gong_get_coaching_metrics', { from: monthAgoIso, to: nowIso }],
        ],
        tools,
      )),
    );
    // The tool requires crmProspectsIds or flowInstanceIds (it rejects {}
    // locally, which would never reach the wire), so probe with a synthetic
    // flow instance: a 400/404 still counts as the endpoint being exercised.
    steps.push(
      await probeTool(call, tools, 'list flow prospects', 'gong_list_flow_prospects', {
        flowInstanceIds: [syntheticId],
      }),
    );

    // ---- Chained reads against real ids when the account has them;
    // otherwise synthetic-id probes so the endpoint is still exercised.
    steps.push(
      await probeTool(call, tools, 'get workspace', 'gong_get_workspace', { workspaceId: workspaceId ?? syntheticId }),
    );
    steps.push(await probeTool(call, tools, 'get user', 'gong_get_user', { userId: userId ?? syntheticId }));
    steps.push(
      await probeTool(call, tools, 'get user settings history', 'gong_get_user_settings_history', {
        userId: userId ?? syntheticId,
      }),
    );
    steps.push(await probeTool(call, tools, 'list tasks', 'gong_list_tasks', { userId: userId ?? syntheticId }));

    // Permission profiles: list real profiles for the real workspace, then
    // read one back if any exist.
    let profileId: string | undefined;
    if (tools['gong_list_permission_profiles']) {
      try {
        const result = await call<{ profiles?: Array<{ id?: string | null }> | null }>(
          'gong_list_permission_profiles',
          { workspaceId: workspaceId ?? syntheticId },
        );
        profileId = result.profiles?.find(profile => profile.id)?.id ?? undefined;
        steps.push(makeStep('list permission profiles', 'gong_list_permission_profiles', 'pass'));
      } catch (error) {
        const message = errorMessage(error);
        steps.push(
          /status=(400|404)/.test(message)
            ? makeStep(
                'list permission profiles',
                'gong_list_permission_profiles',
                'pass',
                `expected error: ${message.slice(0, 120)}`,
              )
            : makeStep('list permission profiles', 'gong_list_permission_profiles', 'fail', message),
        );
      }
    } else {
      steps.push(
        makeStep('list permission profiles', 'gong_list_permission_profiles', 'skip', 'tool not in project toolset'),
      );
    }
    steps.push(
      await probeTool(call, tools, 'get permission profile', 'gong_get_permission_profile', {
        profileId: profileId ?? syntheticId,
      }),
    );
    steps.push(
      await probeTool(call, tools, 'list permission profile users', 'gong_list_permission_profile_users', {
        profileId: profileId ?? syntheticId,
      }),
    );

    // Scorecard / tracker detail reads with synthetic ids (reads, but the
    // account may have none, so a 404 proves the endpoint).
    steps.push(await probeTool(call, tools, 'get scorecard', 'gong_get_scorecard', { scorecardId: syntheticId }));
    steps.push(await probeTool(call, tools, 'get tracker', 'gong_get_tracker', { trackerId: syntheticId }));

    // ---- Stats reads. Gong returns 404 for windows/users with no activity,
    // which probeTool accepts as the endpoint being exercised.
    const statsUser = userId ?? syntheticId;
    steps.push(
      await probeTool(call, tools, 'stats: aggregate activity', 'gong_get_stats_activity_aggregate', {
        userIds: [statsUser],
        referenceDate: today,
      }),
    );
    steps.push(
      await probeTool(call, tools, 'stats: aggregate by period', 'gong_get_stats_activity_aggregate_by_period', {
        userIds: [statsUser],
        fromDateTime: monthAgoIso,
        toDateTime: nowIso,
        groupingPeriod: 'MONTH',
      }),
    );
    steps.push(
      await probeTool(call, tools, 'stats: day by day', 'gong_get_stats_activity_day_by_day', {
        fromDate: monthAgoDate,
        toDate: today,
      }),
    );
    steps.push(
      await probeTool(call, tools, 'stats: scorecards', 'gong_get_stats_activity_scorecards', {
        fromDateTime: monthAgoIso,
        toDateTime: nowIso,
      }),
    );
    steps.push(
      await probeTool(call, tools, 'stats: interaction', 'gong_get_stats_interaction', {
        userIds: [statsUser],
        referenceDate: today,
      }),
    );
    steps.push(
      await probeTool(call, tools, 'get logs', 'gong_get_logs', {
        logType: 'AccessLog',
        fromDateTime: monthAgoIso,
        toDateTime: nowIso,
      }),
    );

    // ---- Call data. Gong answers 404 "No calls found..." for an empty
    // window, so these reads go through probeTool. When the window has real
    // calls, the per-call reads run against the first real id (still reads).
    let callId: string | undefined;
    if (tools['gong_list_calls']) {
      try {
        const result = await call<{ calls?: Array<{ id: string }> | null }>('gong_list_calls', {
          fromDateTime: monthAgoIso,
          toDateTime: nowIso,
        });
        callId = result.calls?.[0]?.id;
        steps.push(makeStep('list calls', 'gong_list_calls', 'pass', `${result.calls?.length ?? 0} calls in window`));
      } catch (error) {
        const message = errorMessage(error);
        steps.push(
          /status=404/.test(message)
            ? makeStep('list calls', 'gong_list_calls', 'pass', "no calls in window (404 is Gong's empty result)")
            : makeStep('list calls', 'gong_list_calls', 'fail', message),
        );
      }
    } else {
      steps.push(makeStep('list calls', 'gong_list_calls', 'skip', 'tool not in project toolset'));
    }
    steps.push(
      await probeTool(call, tools, 'list call transcripts', 'gong_list_call_transcripts', {
        fromDateTime: monthAgoIso,
        toDateTime: nowIso,
      }),
    );
    steps.push(
      await probeTool(call, tools, 'fetch extensive call data', 'gong_fetch_call_extensive_data', {
        fromDateTime: monthAgoIso,
        toDateTime: nowIso,
      }),
    );
    steps.push(
      await probeTool(call, tools, 'fetch call transcripts', 'gong_fetch_call_transcripts', {
        from: monthAgoIso,
        to: nowIso,
      }),
    );
    const readCallId = callId ?? syntheticId;
    steps.push(await probeTool(call, tools, 'get call', 'gong_get_call', { id: readCallId }));
    steps.push(await probeTool(call, tools, 'get call transcript', 'gong_get_call_transcript', { callId: readCallId }));
    steps.push(await probeTool(call, tools, 'get call media', 'gong_get_call_media', { callId: readCallId }));
    steps.push(
      await probeTool(call, tools, 'get call users access', 'gong_get_call_users_access', { callId: readCallId }),
    );
    // Access writes always use the synthetic call id so no real call's
    // visibility changes even when the account has calls.
    steps.push(
      await probeTool(call, tools, 'add call users access', 'gong_add_call_users_access', {
        callId: syntheticId,
        userIds: [syntheticId],
      }),
    );
    steps.push(
      await probeTool(call, tools, 'remove call users access', 'gong_remove_call_users_access', {
        callId: syntheticId,
        userIds: [syntheticId],
      }),
    );

    // ---- Engage flows (synthetic ids / unknown owner email → 404s).
    steps.push(await probeTool(call, tools, 'list flows', 'gong_list_flows', { flowOwnerEmail: smokeEmail }));
    steps.push(
      await probeTool(call, tools, 'list flow folders', 'gong_list_flow_folders', { flowFolderOwnerEmail: smokeEmail }),
    );
    steps.push(await probeTool(call, tools, 'get flow steps', 'gong_get_flow_steps', { flowIds: [syntheticId] }));
    steps.push(
      // This tool wraps provider errors into an ActionError that keeps only
      // the message ("Provider request failed (404)."), dropping the status
      // field the default probe regex reads — so also accept that message for
      // the expected rejection statuses. Platform refusals word their message
      // differently and still fail.
      await probeTool(
        call,
        tools,
        'assign prospects (cool-off override)',
        'gong_assign_prospects_cool_off_override',
        {
          flowId: syntheticId,
          crmProspectsIds: [`mastra-smoke-${runId}`],
          flowInstanceOwnerEmail: smokeEmail,
        },
        /status=(400|404|409|422)|not found|request failed \((400|404|409|422)\)/i,
      ),
    );
    steps.push(
      await probeTool(call, tools, 'remove prospects from flow', 'gong_remove_prospects_from_flow', {
        flowInstanceIds: [syntheticId],
      }),
    );
    steps.push(
      await probeTool(call, tools, 'unassign flow by crm id', 'gong_unassign_flow_by_crm_id', {
        crmProspectIds: [`mastra-smoke-${runId}`],
        flowId: syntheticId,
      }),
    );
    steps.push(
      await probeTool(call, tools, 'get bulk assignment results', 'gong_get_bulk_assignment_results', {
        bulkAssignmentId: syntheticId,
      }),
    );
    steps.push(
      // Synthetic user too: a write probe must not reference a real user.
      await probeTool(call, tools, 'update task', 'gong_update_task', {
        taskId: syntheticId,
        userId: syntheticId,
        status: 'OPEN',
      }),
    );

    // ---- AI entity tools (beta-gated on many accounts; see header comment).
    // Accounts without the beta get HTTP 405, which the tool surfaces as a
    // typed feature_not_available error — an exercised endpoint, not an answer.
    steps.push(
      await probeTool(
        call,
        tools,
        'ask entity',
        'gong_ask_entity',
        {
          entityType: 'Account',
          entityId: syntheticId,
          question: `mastra smoke ${runId}: what is the status?`,
        },
        /status=(400|404|409|422)|not found|not available on this account/i,
      ),
    );
    steps.push(
      await probeTool(call, tools, 'get entity brief', 'gong_get_entity_brief', {
        entityType: 'ACCOUNT',
        entityId: syntheticId,
        workspaceId: workspaceId ?? syntheticId,
        briefName: 'Default',
        timePeriod: 'LAST_30DAYS',
      }),
    );

    // ---- CRM integration suite. Lookup probes and the synthetic-id delete
    // probe always run (the synthetic id is outside Gong's id space, and the
    // generated delete surfaces 401/404/409 as typed errors instead of
    // fabricating success). The register→delete lifecycle persists an
    // account-level integration whose acceptance is decided by Gong, not by a
    // fixture we own, so it only runs under the sandbox opt-in; a created
    // integration is deleted immediately and a failed delete is a surfaced
    // leak (fail + log.error), never a silent pass.
    if (!tools['gong_register_crm_integration']) {
      steps.push(
        makeStep('register crm integration', 'gong_register_crm_integration', 'skip', 'tool not in project toolset'),
      );
    } else if (!sandbox) {
      steps.push(
        gated(
          'register crm integration',
          'gong_register_crm_integration',
          'registers an account-level CRM integration (no owned fixture to guarantee rejection)',
        ),
      );
    } else {
      try {
        const registered = await call<{ integrationId?: string | number }>('gong_register_crm_integration', {
          ownerEmail: smokeEmail,
          name: `mastra-smoke-${runId}`,
        });
        const createdId = registered.integrationId;
        steps.push(
          makeStep(
            'register crm integration',
            'gong_register_crm_integration',
            'pass',
            `created ${createdId}; cleaning up`,
          ),
        );
        try {
          await call('gong_delete_crm_integration', {
            integrationId: String(createdId),
            clientRequestId: `mastra-smoke-${runId}-delete`,
          });
          steps.push(makeStep('delete crm integration (cleanup)', 'gong_delete_crm_integration', 'pass'));
        } catch (error) {
          log.error(`Leaked smoke CRM integration ${createdId}`, errorMessage(error));
          steps.push(
            makeStep('delete crm integration (cleanup)', 'gong_delete_crm_integration', 'fail', errorMessage(error)),
          );
        }
      } catch (error) {
        const message = errorMessage(error);
        steps.push(
          /status=(400|404|409|422)|not found/i.test(message)
            ? makeStep(
                'register crm integration',
                'gong_register_crm_integration',
                'pass',
                `expected rejection for unknown owner: ${message.slice(0, 120)}`,
              )
            : makeStep('register crm integration', 'gong_register_crm_integration', 'fail', message),
        );
      }
    }
    // Synthetic-id delete: must surface the typed not_found error (the
    // upstream template's fabricated `{}` success is adapted away).
    steps.push(
      await probeTool(call, tools, 'delete crm integration', 'gong_delete_crm_integration', {
        integrationId: syntheticId,
        clientRequestId: `mastra-smoke-${runId}-delete`,
      }),
    );
    steps.push(
      await probeTool(call, tools, 'get crm request status', 'gong_get_crm_request_status', {
        integrationId: syntheticId,
        clientRequestId: `mastra-smoke-${runId}`,
      }),
    );
    steps.push(
      await probeTool(call, tools, 'get crm entities', 'gong_get_crm_entities', {
        entityType: 'ACCOUNT',
        integrationId: syntheticId,
        objectsCrmIds: [`mastra-smoke-${runId}`],
      }),
    );
    steps.push(
      await probeTool(call, tools, 'get crm entity schema', 'gong_get_crm_entity_schema', {
        integrationId: syntheticId,
        entityType: 'ACCOUNT',
      }),
    );
    // CRM uploads persist schema/entity data on Gong's side and have no
    // delete; even with synthetic ids they are upload writes, so they only
    // run under the sandbox opt-in (where the synthetic integration id still
    // guarantees a rejection — it names no real integration).
    if (!tools['gong_upload_crm_entity_schema']) {
      steps.push(
        makeStep('upload crm entity schema', 'gong_upload_crm_entity_schema', 'skip', 'tool not in project toolset'),
      );
    } else if (!sandbox) {
      steps.push(
        gated('upload crm entity schema', 'gong_upload_crm_entity_schema', 'uploads CRM schema with no delete API'),
      );
    } else {
      steps.push(
        await probeTool(call, tools, 'upload crm entity schema', 'gong_upload_crm_entity_schema', {
          integrationId: syntheticId,
          objectType: 'ACCOUNT',
          fields: [{ uniqueName: `mastra_smoke_${runId}`, label: `Mastra Smoke ${runId}`, type: 'STRING' }],
        }),
      );
    }
    if (!tools['gong_upload_crm_entities']) {
      steps.push(makeStep('upload crm entities', 'gong_upload_crm_entities', 'skip', 'tool not in project toolset'));
    } else if (!sandbox) {
      steps.push(gated('upload crm entities', 'gong_upload_crm_entities', 'uploads CRM records with no delete API'));
    } else {
      steps.push(
        await probeTool(call, tools, 'upload crm entities', 'gong_upload_crm_entities', {
          integrationId: syntheticId,
          entityType: 'ACCOUNT',
          entities: [{ objectId: `mastra-smoke-${runId}`, modifiedDate: nowIso }],
          clientRequestId: `mastra-smoke-${runId}`,
        }),
      );
    }

    // ---- Meetings (beta API). Creating a meeting depends on Gong accepting
    // the organizer — not on a fixture we own — so the create→delete lifecycle
    // only runs under the sandbox opt-in (invitees stay empty: no mail).
    // Synthetic-id delete/update probes always run; the id names no real
    // meeting, so nothing real can change.
    const meetingWindowStart = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000)
      .toISOString()
      .replace(/\.\d{3}Z$/, 'Z');
    const meetingWindowEnd = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000 + 30 * 60 * 1000)
      .toISOString()
      .replace(/\.\d{3}Z$/, 'Z');
    if (!tools['gong_create_meeting']) {
      steps.push(makeStep('create meeting', 'gong_create_meeting', 'skip', 'tool not in project toolset'));
    } else if (!sandbox) {
      steps.push(
        gated(
          'create meeting',
          'gong_create_meeting',
          'creates a meeting record (no owned fixture to guarantee rejection)',
        ),
      );
    } else {
      try {
        const created = await call<{ meetingId?: string | number }>('gong_create_meeting', {
          title: `mastra-smoke-${runId}`,
          startTime: meetingWindowStart,
          endTime: meetingWindowEnd,
          organizerEmail: smokeEmail,
          invitees: [],
        });
        steps.push(
          makeStep('create meeting', 'gong_create_meeting', 'pass', `created ${created.meetingId}; cleaning up`),
        );
        try {
          await call('gong_delete_meeting', { meetingId: String(created.meetingId), organizerEmail: smokeEmail });
          steps.push(makeStep('delete meeting (cleanup)', 'gong_delete_meeting', 'pass'));
        } catch (error) {
          log.error(`Leaked smoke meeting ${created.meetingId}`, errorMessage(error));
          steps.push(makeStep('delete meeting (cleanup)', 'gong_delete_meeting', 'fail', errorMessage(error)));
        }
      } catch (error) {
        const message = errorMessage(error);
        steps.push(
          /status=(400|403|404|409|422)|not found/i.test(message)
            ? makeStep(
                'create meeting',
                'gong_create_meeting',
                'pass',
                `expected rejection for unknown organizer: ${message.slice(0, 120)}`,
              )
            : makeStep('create meeting', 'gong_create_meeting', 'fail', message),
        );
      }
    }
    // Synthetic-id delete (Gong treats deleting an unknown meeting as
    // idempotent success; the id can name no real meeting either way).
    steps.push(
      await probeTool(call, tools, 'delete meeting', 'gong_delete_meeting', {
        meetingId: syntheticId,
        organizerEmail: smokeEmail,
      }),
    );
    steps.push(
      await probeTool(call, tools, 'update meeting', 'gong_update_meeting', {
        meetingId: syntheticId,
        startTime: meetingWindowStart,
        endTime: meetingWindowEnd,
        organizerEmail: smokeEmail,
        invitees: [],
      }),
    );
    steps.push(
      await probeTool(call, tools, 'get meeting integration status', 'gong_get_meeting_integration_status', {
        emails: [smokeEmail],
      }),
    );

    // ---- Permission profile writes. Gong has no delete-permission-profile
    // endpoint, so a create that succeeded could never be cleaned up: the
    // create probe is sandbox-gated even with a synthetic workspace id. The
    // update probe targets a synthetic profile id (updates cannot create), so
    // it always runs.
    if (!tools['gong_create_permission_profile']) {
      steps.push(
        makeStep('create permission profile', 'gong_create_permission_profile', 'skip', 'tool not in project toolset'),
      );
    } else if (!sandbox) {
      steps.push(
        gated(
          'create permission profile',
          'gong_create_permission_profile',
          'creates a permission profile with no delete API',
        ),
      );
    } else {
      steps.push(
        await probeTool(call, tools, 'create permission profile', 'gong_create_permission_profile', {
          workspaceId: syntheticId,
          profileId: syntheticId,
          profileName: `mastra-smoke-${runId}`,
          description: `mastra smoke probe ${runId} (synthetic workspace; must be rejected)`,
          libraryFolderAccess: { permissionLevel: 'none' },
        }),
      );
    }
    steps.push(
      await probeTool(call, tools, 'update permission profile', 'gong_update_permission_profile', {
        profileId: syntheticId,
        name: `mastra-smoke-${runId}`,
      }),
    );

    // ---- Account-level settings / events / uploads. None of these defaults
    // is provably a no-op (an empty settings array could still rewrite
    // account config; a digital interaction or call upload could persist
    // before validation), so every one is sandbox-gated.
    if (!tools['gong_update_integration_settings']) {
      steps.push(
        makeStep(
          'update integration settings',
          'gong_update_integration_settings',
          'skip',
          'tool not in project toolset',
        ),
      );
    } else if (!sandbox) {
      steps.push(
        gated(
          'update integration settings',
          'gong_update_integration_settings',
          'writes account-wide integration settings (empty payload is not a guaranteed no-op)',
        ),
      );
    } else {
      steps.push(
        await probeTool(call, tools, 'update integration settings', 'gong_update_integration_settings', {
          integrationTypeSettings: [],
        }),
      );
    }
    if (!tools['gong_post_digital_interaction']) {
      steps.push(
        makeStep('post digital interaction', 'gong_post_digital_interaction', 'skip', 'tool not in project toolset'),
      );
    } else if (!sandbox) {
      steps.push(
        gated(
          'post digital interaction',
          'gong_post_digital_interaction',
          'stores a digital interaction event with no delete API',
        ),
      );
    } else {
      // No actorEmail and no trackingId: Gong documents one as required, so
      // this is expected to be rejected; in a disposable sandbox a stored
      // run-tagged event is acceptable either way.
      steps.push(
        await probeTool(call, tools, 'post digital interaction', 'gong_post_digital_interaction', {
          eventId: `mastra-smoke-${runId}`,
          timestamp: nowIso,
          interactionType: 'page viewed',
          interaction: {
            contentTitle: `mastra-smoke-${runId}`,
            contentUrl: `https://example.invalid/mastra-smoke-${runId}`,
          },
        }),
      );
    }
    if (!tools['gong_upload_call']) {
      steps.push(makeStep('upload call', 'gong_upload_call', 'skip', 'tool not in project toolset'));
    } else if (!sandbox) {
      steps.push(
        gated(
          'upload call',
          'gong_upload_call',
          'uploads a call record with no delete API (rejection before persistence is not guaranteed)',
        ),
      );
    } else {
      steps.push(
        await probeTool(
          async <T>(toolId: string, input: unknown): Promise<T> => {
            const result = await call<T>(toolId, input);
            const detail = `No delete API for uploaded calls. Manual cleanup required (${runId}): ${JSON.stringify(result)}`;
            log.error(detail);
            steps.push(makeStep('delete uploaded call (cleanup)', undefined, 'skip', detail));
            return result;
          },
          tools,
          'upload call',
          'gong_upload_call',
          {
            clientUniqueId: `mastra-smoke-${runId}`,
            actualStart: nowIso,
            direction: 'Outbound',
            primaryUser: syntheticId,
            parties: [{ speakerId: 's1', emailAddress: smokeEmail, affiliation: 'Internal' }],
          },
        ),
      );
    }

    // ---- Data privacy. Lookups are reads and always run; both use
    // identifiers that are never real (runId-tagged .invalid address,
    // reserved fictional number). ERASURE is irreversible and stored records
    // could reference even a fictional number, so both delete tools are
    // sandbox-gated.
    steps.push(
      await probeTool(call, tools, 'get data for email', 'gong_get_data_for_email', { emailAddress: smokeEmail }),
    );
    steps.push(
      await probeTool(call, tools, 'get data for phone', 'gong_get_data_for_phone', { phoneNumber: smokePhone }),
    );
    if (!tools['gong_delete_data_for_email']) {
      steps.push(
        makeStep('delete data for email', 'gong_delete_data_for_email', 'skip', 'tool not in project toolset'),
      );
    } else if (!sandbox) {
      steps.push(gated('delete data for email', 'gong_delete_data_for_email', 'irreversible data-privacy erasure'));
    } else {
      steps.push(
        await probeTool(call, tools, 'delete data for email', 'gong_delete_data_for_email', {
          emailAddress: smokeEmail,
        }),
      );
    }
    if (!tools['gong_delete_data_for_phone']) {
      steps.push(
        makeStep('delete data for phone', 'gong_delete_data_for_phone', 'skip', 'tool not in project toolset'),
      );
    } else if (!sandbox) {
      steps.push(gated('delete data for phone', 'gong_delete_data_for_phone', 'irreversible data-privacy erasure'));
    } else {
      steps.push(
        await probeTool(call, tools, 'delete data for phone', 'gong_delete_data_for_phone', {
          phoneNumber: smokePhone,
        }),
      );
    }

    return steps;
  },
};
