import type { Scenario, ScenarioStep } from '../scenario.js';
import { makeStep, errorMessage, requireTools, runReadBatch, probeTool } from '../scenario.js';

/** incident.io names the list after the resource (`incidents`, `users`), so take the first list in the response. */
function firstId(response: Record<string, unknown>): string | undefined {
  const list = Object.values(response).find(Array.isArray) as Array<{ id?: string }> | undefined;
  return list?.[0]?.id;
}

/**
 * Deep incident.io scenario: follow-up, action and attachment lifecycles on an
 * existing real incident, plus the broad read-only catalog/incident/schedule/alert
 * surface.
 *
 * Creating or transitioning real incidents / sending incident updates / sending
 * alerts drives paging and side effects, so those mutators are only probed with
 * synthetic IDs. Routing is still exercised: a 404/400 from the real API after
 * reaching the right endpoint proves the tool wiring works.
 */
export const incidentIoScenario: Scenario = {
  integrationId: 'incident-io',
  summary: 'follow-up + action CRUD + attachment lifecycle + full catalog/incident/schedule/alert surface',
  async run({ tools, runId, call, log }) {
    const steps: ScenarioStep[] = [];
    const missing = requireTools(tools, [
      'incident_io_list_incidents',
      'incident_io_create_follow_up',
      'incident_io_delete_follow_up',
    ]);
    if (missing) {
      steps.push({ name: 'preflight', status: 'skip', detail: missing });
      return steps;
    }

    // ---- pick an existing incident so we can hang follow-ups/actions on it ----
    const incidents = await call<Record<string, unknown>>('incident_io_list_incidents', { page_size: 1 });
    const incidentId = firstId(incidents);
    if (!incidentId) {
      steps.push(makeStep('pick incident', 'incident_io_list_incidents', 'skip', 'No incidents visible to the token.'));
      return steps;
    }
    steps.push(makeStep('pick incident', 'incident_io_list_incidents', 'pass', incidentId));

    // ---- broad read-only surface ----
    steps.push(
      ...(await runReadBatch(
        call,
        [
          ['incident_io_list_users', { page_size: 5 }],
          ['incident_io_list_teams', { page_size: 5 }],
          ['incident_io_list_severities', {}],
          ['incident_io_list_incident_types', {}],
          ['incident_io_list_incident_statuses', {}],
          ['incident_io_list_incident_roles', {}],
          ['incident_io_list_schedules', { page_size: 5 }],
          ['incident_io_list_catalog_types', {}],
          ['incident_io_list_catalog_resources', {}],
          ['incident_io_list_follow_ups', { page_size: 5 }],
          ['incident_io_list_actions', { page_size: 5 }],
          ['incident_io_list_alerts', { page_size: 5 }],
          ['incident_io_list_alert_tags', { page_size: 5 }],
          ['incident_io_list_incident_alerts', { incident_id: incidentId, page_size: 5 }],
          ['incident_io_list_incident_attachments', { incident_id: incidentId }],
          ['incident_io_list_incident_relationships', { incident_id: incidentId, page_size: 5 }],
          ['incident_io_list_incident_activity_log_entries', { incident_id: incidentId, page_size: 5 }],
          ['incident_io_list_call_sessions', { incident_id: incidentId, page_size: 5 }],
          ['incident_io_list_maintenance_windows', { page_size: 5 }],
          ['incident_io_list_escalations', { incident_id: incidentId, page_size: 5 }],
          ['incident_io_list_escalation_paths', { page_size: 5 }],
          ['incident_io_list_status_pages', { page_size: 5 }],
          ['incident_io_list_incident_participants', { incident_id: incidentId }],
          ['incident_io_list_incident_participant_workloads', { incident_id: incidentId }],
          ['incident_io_list_incident_timeline_items', { incident_id: incidentId, page_size: 5 }],
          ['incident_io_list_incident_timestamps', {}],
          ['incident_io_list_incident_updates', { incident_id: incidentId, page_size: 5 }],
          ['incident_io_list_postmortem_documents', { page_size: 5 }],
        ],
        tools,
      )),
    );

    // ---- single-entity reads: derive an ID from the broad lists where possible ----
    type Listed = Record<string, unknown>;
    const safeList = async (id: string, input: unknown): Promise<Listed> => {
      try {
        return await call<Listed>(id, input);
      } catch {
        return {};
      }
    };
    const [
      users,
      teams,
      severities,
      incidentStatuses,
      incidentTypes,
      incidentRoles,
      timestamps,
      catalogTypes,
      schedules,
      alerts,
    ] = await Promise.all([
      safeList('incident_io_list_users', { page_size: 1 }),
      safeList('incident_io_list_teams', { page_size: 1 }),
      safeList('incident_io_list_severities', {}),
      safeList('incident_io_list_incident_statuses', {}),
      safeList('incident_io_list_incident_types', {}),
      safeList('incident_io_list_incident_roles', {}),
      safeList('incident_io_list_incident_timestamps', {}),
      safeList('incident_io_list_catalog_types', {}),
      safeList('incident_io_list_schedules', { page_size: 1 }),
      safeList('incident_io_list_alerts', { page_size: 1 }),
    ]);

    const userId = firstId(users);
    const teamId = firstId(teams);
    const severityId = firstId(severities);
    const incidentStatusId = firstId(incidentStatuses);
    const incidentTypeId = firstId(incidentTypes);
    const incidentRoleId = firstId(incidentRoles);
    const timestampId = firstId(timestamps);
    const catalogTypeId = firstId(catalogTypes);
    const scheduleId = firstId(schedules);
    const alertId = firstId(alerts);

    const probeId = (id: string | undefined, fallback: string) => id ?? fallback;

    // Reads that require a parent id; probe with a synthetic one when the
    // workspace has no such resource (404 still proves endpoint routing).
    steps.push(
      await probeTool(call, tools, 'list catalog entries', 'incident_io_list_catalog_entries', {
        catalog_type_id: probeId(catalogTypeId, `catalog-type-smoke-${runId}`),
      }),
    );
    const scheduleProbeId = probeId(scheduleId, `schedule-smoke-${runId}`);
    steps.push(
      await probeTool(call, tools, 'list schedule entries', 'incident_io_list_schedule_entries', {
        schedule_id: scheduleProbeId,
      }),
    );
    steps.push(
      await probeTool(call, tools, 'list schedule overrides', 'incident_io_list_schedule_overrides', {
        schedule_id: scheduleProbeId,
      }),
    );
    steps.push(
      await probeTool(call, tools, 'list schedule replicas', 'incident_io_list_schedule_replicas', {
        schedule_id: scheduleProbeId,
      }),
    );
    steps.push(
      await probeTool(call, tools, 'list schedule sync rules', 'incident_io_list_schedule_sync_rules', {
        schedule_id: scheduleProbeId,
      }),
    );
    const userProbeId = probeId(userId, `01000000-0000-0000-0000-${runId.padEnd(12, '0').slice(-12)}`);
    steps.push(
      await probeTool(call, tools, 'list user notification methods', 'incident_io_list_user_notification_methods', {
        user_id: userProbeId,
      }),
    );
    steps.push(
      await probeTool(call, tools, 'list user notification rules', 'incident_io_list_user_notification_rules', {
        user_id: userProbeId,
      }),
    );

    if (tools['incident_io_get_incident']) {
      try {
        await call('incident_io_get_incident', { id: incidentId });
        steps.push(makeStep('read incident', 'incident_io_get_incident', 'pass'));
      } catch (error) {
        steps.push(makeStep('read incident', 'incident_io_get_incident', 'fail', errorMessage(error)));
      }
    }
    if (tools['incident_io_get_user']) {
      steps.push(
        await probeTool(call, tools, 'read user', 'incident_io_get_user', {
          id: probeId(userId, `01000000-0000-0000-0000-${runId.padEnd(12, '0').slice(-12)}`),
        }),
      );
    }
    if (tools['incident_io_get_user_paging_provider']) {
      steps.push(
        await probeTool(call, tools, 'read user paging provider', 'incident_io_get_user_paging_provider', {
          user_id: probeId(userId, `01000000-0000-0000-0000-${runId.padEnd(12, '0').slice(-12)}`),
        }),
      );
    }
    if (tools['incident_io_get_team']) {
      steps.push(
        await probeTool(call, tools, 'read team', 'incident_io_get_team', {
          id: probeId(teamId, `team-smoke-${runId}`),
        }),
      );
    }
    if (tools['incident_io_get_severity']) {
      steps.push(
        await probeTool(call, tools, 'read severity', 'incident_io_get_severity', {
          id: probeId(severityId, `severity-smoke-${runId}`),
        }),
      );
    }
    if (tools['incident_io_get_incident_status']) {
      steps.push(
        await probeTool(call, tools, 'read incident status', 'incident_io_get_incident_status', {
          id: probeId(incidentStatusId, `status-smoke-${runId}`),
        }),
      );
    }
    if (tools['incident_io_get_incident_type']) {
      steps.push(
        await probeTool(call, tools, 'read incident type', 'incident_io_get_incident_type', {
          id: probeId(incidentTypeId, `type-smoke-${runId}`),
        }),
      );
    }
    if (tools['incident_io_get_incident_role']) {
      steps.push(
        await probeTool(call, tools, 'read incident role', 'incident_io_get_incident_role', {
          id: probeId(incidentRoleId, `role-smoke-${runId}`),
        }),
      );
    }
    if (tools['incident_io_get_incident_timestamp']) {
      steps.push(
        await probeTool(call, tools, 'read incident timestamp', 'incident_io_get_incident_timestamp', {
          id: probeId(timestampId, `timestamp-smoke-${runId}`),
        }),
      );
    }
    if (tools['incident_io_get_catalog_type']) {
      steps.push(
        await probeTool(call, tools, 'read catalog type', 'incident_io_get_catalog_type', {
          id: probeId(catalogTypeId, `catalog-smoke-${runId}`),
        }),
      );
    }
    if (tools['incident_io_get_catalog_entry']) {
      steps.push(
        await probeTool(call, tools, 'read catalog entry', 'incident_io_get_catalog_entry', {
          id: `entry-smoke-${runId}`,
          expand: false,
        }),
      );
    }
    if (tools['incident_io_get_schedule']) {
      steps.push(
        await probeTool(call, tools, 'read schedule', 'incident_io_get_schedule', {
          id: probeId(scheduleId, `schedule-smoke-${runId}`),
        }),
      );
    }
    if (tools['incident_io_get_schedule_override']) {
      steps.push(
        await probeTool(call, tools, 'read schedule override', 'incident_io_get_schedule_override', {
          id: `override-smoke-${runId}`,
        }),
      );
    }
    if (tools['incident_io_get_schedule_replica']) {
      steps.push(
        await probeTool(call, tools, 'read schedule replica', 'incident_io_get_schedule_replica', {
          schedule_id: probeId(scheduleId, `schedule-smoke-${runId}`),
          id: `replica-smoke-${runId}`,
        }),
      );
    }
    if (tools['incident_io_get_schedule_sync_rule']) {
      steps.push(
        await probeTool(call, tools, 'read schedule sync rule', 'incident_io_get_schedule_sync_rule', {
          schedule_id: probeId(scheduleId, `schedule-smoke-${runId}`),
          id: `rule-smoke-${runId}`,
        }),
      );
    }
    if (tools['incident_io_get_postmortem_document']) {
      steps.push(
        await probeTool(call, tools, 'read postmortem', 'incident_io_get_postmortem_document', {
          id: `pm-smoke-${runId}`,
        }),
      );
    }
    if (tools['incident_io_get_postmortem_document_content']) {
      steps.push(
        await probeTool(call, tools, 'read postmortem content', 'incident_io_get_postmortem_document_content', {
          id: `pm-smoke-${runId}`,
        }),
      );
    }
    if (tools['incident_io_get_alert']) {
      steps.push(
        await probeTool(call, tools, 'read alert', 'incident_io_get_alert', {
          id: probeId(alertId, `alert-smoke-${runId}`),
        }),
      );
    }

    const [callSessions, escalations, escalationPaths, statusPages] = await Promise.all([
      safeList('incident_io_list_call_sessions', { incident_id: incidentId, page_size: 1 }),
      safeList('incident_io_list_escalations', { page_size: 1 }),
      safeList('incident_io_list_escalation_paths', { page_size: 1 }),
      safeList('incident_io_list_status_pages', { page_size: 1 }),
    ]);
    const readAlertId = probeId(alertId, `alert-smoke-${runId}`);
    const reads: Array<[string, Record<string, unknown>]> = [
      ['incident_io_list_alert_notes', { alert_id: readAlertId }],
      ['incident_io_get_alert_note', { id: `note-smoke-${runId}` }],
      ['incident_io_list_alert_attachments', { alert_id: readAlertId }],
      [
        'incident_io_list_call_transcript_entries',
        { call_session_id: probeId(firstId(callSessions), `call-smoke-${runId}`) },
      ],
      ['incident_io_get_escalation', { id: probeId(firstId(escalations), `escalation-smoke-${runId}`) }],
      ['incident_io_get_escalation_path', { id: probeId(firstId(escalationPaths), `path-smoke-${runId}`) }],
      [
        'incident_io_list_status_page_incidents',
        { status_page_id: probeId(firstId(statusPages), `status-page-smoke-${runId}`), page_size: 5 },
      ],
    ];
    for (const [toolId, input] of reads) {
      steps.push(await probeTool(call, tools, toolId.replace('incident_io_', '').replaceAll('_', ' '), toolId, input));
    }

    // ---- action lifecycle tied to real incident ----
    let actionId: string | undefined;
    // Only create an action we can remove again, so a run never leaves one behind.
    if (tools['incident_io_create_action'] && tools['incident_io_delete_action']) {
      try {
        const action = await call<{ action?: { id?: string }; id?: string }>('incident_io_create_action', {
          body: {
            incident_id: incidentId,
            description: `${runId} smoke action — safe to delete`,
          },
        });
        actionId = action.action?.id ?? action.id;
        steps.push(makeStep('create action', 'incident_io_create_action', 'pass', actionId));
      } catch (error) {
        steps.push(makeStep('create action', 'incident_io_create_action', 'fail', errorMessage(error)));
      }
    }
    if (actionId && tools['incident_io_get_action']) {
      try {
        await call('incident_io_get_action', { id: actionId });
        steps.push(makeStep('read action', 'incident_io_get_action', 'pass'));
      } catch (error) {
        steps.push(makeStep('read action', 'incident_io_get_action', 'fail', errorMessage(error)));
      }
    } else if (tools['incident_io_get_action']) {
      steps.push(
        await probeTool(call, tools, 'read action', 'incident_io_get_action', { id: `action-smoke-${runId}` }),
      );
    }
    if (actionId && tools['incident_io_update_action']) {
      try {
        await call('incident_io_update_action', {
          id: actionId,
          body: {
            description: `${runId} smoke action (updated)`,
            status: 'not_doing',
          },
        });
        steps.push(makeStep('update action', 'incident_io_update_action', 'pass'));
      } catch (error) {
        steps.push(makeStep('update action', 'incident_io_update_action', 'fail', errorMessage(error)));
      }
    } else if (tools['incident_io_update_action']) {
      steps.push(
        await probeTool(call, tools, 'update action', 'incident_io_update_action', {
          id: `action-smoke-${runId}`,
          body: { description: 'smoke', status: 'not_doing' },
        }),
      );
    }
    if (actionId && tools['incident_io_delete_action']) {
      try {
        await call('incident_io_delete_action', { id: actionId });
        steps.push(makeStep('delete action', 'incident_io_delete_action', 'pass'));
      } catch (error) {
        log.error(`Failed to delete smoke action ${actionId}`, errorMessage(error));
        steps.push(makeStep('delete action', 'incident_io_delete_action', 'fail', errorMessage(error)));
      }
    } else if (tools['incident_io_delete_action']) {
      steps.push(
        await probeTool(call, tools, 'delete action', 'incident_io_delete_action', { id: `action-smoke-${runId}` }),
      );
    }

    // ---- attachment lifecycle tied to real incident ----
    let attachmentId: string | undefined;
    // Only add a link we can remove again, so a run never leaves one on the incident.
    if (tools['incident_io_create_incident_attachment'] && tools['incident_io_delete_incident_attachment']) {
      try {
        const created = await call<{ incident_attachment: { id: string } }>('incident_io_create_incident_attachment', {
          body: {
            incident_id: incidentId,
            resource: {
              resource_type: 'arbitrary_url',
              url: `https://example.com/${runId}`,
              title: `${runId} smoke link, safe to delete`,
            },
          },
        });
        attachmentId = created.incident_attachment.id;
        steps.push(
          makeStep('create incident attachment', 'incident_io_create_incident_attachment', 'pass', attachmentId),
        );
      } catch (error) {
        steps.push(
          makeStep('create incident attachment', 'incident_io_create_incident_attachment', 'fail', errorMessage(error)),
        );
      }
    }
    if (attachmentId && tools['incident_io_list_incident_attachments']) {
      try {
        const listed = await call<{ incident_attachments: Array<{ id: string }> }>(
          'incident_io_list_incident_attachments',
          { incident_id: incidentId },
        );
        const found = listed.incident_attachments.some(attachment => attachment.id === attachmentId);
        steps.push(
          makeStep(
            'find created incident attachment',
            'incident_io_list_incident_attachments',
            found ? 'pass' : 'fail',
            found ? undefined : `attachment ${attachmentId} missing from the incident`,
          ),
        );
      } catch (error) {
        steps.push(
          makeStep(
            'find created incident attachment',
            'incident_io_list_incident_attachments',
            'fail',
            errorMessage(error),
          ),
        );
      }
    }
    if (attachmentId && tools['incident_io_delete_incident_attachment']) {
      try {
        await call('incident_io_delete_incident_attachment', { id: attachmentId });
        steps.push(makeStep('delete incident attachment', 'incident_io_delete_incident_attachment', 'pass'));
      } catch (error) {
        log.error(`Failed to delete smoke incident attachment ${attachmentId}`, errorMessage(error));
        steps.push(
          makeStep('delete incident attachment', 'incident_io_delete_incident_attachment', 'fail', errorMessage(error)),
        );
      }
    } else if (tools['incident_io_delete_incident_attachment']) {
      steps.push(
        await probeTool(call, tools, 'delete incident attachment', 'incident_io_delete_incident_attachment', {
          id: `attachment-smoke-${runId}`,
        }),
      );
    }

    // ---- destructive mutators probed with synthetic IDs only ----
    // Never pass real incident or alert ids here: these endpoints rename
    // incidents, post updates that page responders, and resolve live alerts.
    // Synthetic ids make the API reject the request after routing.
    const syntheticIncidentId = `incident-smoke-${runId}`;
    const syntheticAlertId = `alert-smoke-${runId}`;
    const writes: Array<[string, Record<string, unknown>]> = [
      ['incident_io_create_alert_note', { body: { alert_id: syntheticAlertId, content: `${runId} smoke note` } }],
      ['incident_io_update_alert_note', { id: `note-smoke-${runId}`, body: { content: `${runId} smoke note` } }],
      ['incident_io_delete_alert_note', { id: `note-smoke-${runId}` }],
      [
        'incident_io_create_alert_attachment',
        { body: { alert_id: syntheticAlertId, url: `https://example.com/${runId}` } },
      ],
      ['incident_io_delete_alert_attachment', { id: `attachment-smoke-${runId}` }],
    ];
    for (const [toolId, input] of writes) {
      steps.push(await probeTool(call, tools, toolId.replace('incident_io_', '').replaceAll('_', ' '), toolId, input));
    }
    if (tools['incident_io_create_incident']) {
      steps.push(
        await probeTool(call, tools, 'create incident', 'incident_io_create_incident', {
          body: {
            idempotency_key: `smoke-${runId}`,
            visibility: 'public',
            name: `${runId} smoke incident`,
            // Invalid severity id guarantees a 4xx before any incident is declared.
            severity_id: `severity-smoke-${runId}`,
          },
        }),
      );
    }
    if (tools['incident_io_update_incident']) {
      steps.push(
        await probeTool(call, tools, 'update incident', 'incident_io_update_incident', {
          id: syntheticIncidentId,
          body: {
            incident: { name: `${runId} smoke update (probe)` },
            notify_incident_channel: false,
          },
        }),
      );
    }
    if (tools['incident_io_create_incident_update']) {
      steps.push(
        await probeTool(call, tools, 'create incident update', 'incident_io_create_incident_update', {
          body: {
            idempotency_key: `smoke-update-${runId}`,
            incident_id: syntheticIncidentId,
            message: `${runId} smoke update (probe)`,
          },
        }),
      );
    }
    if (tools['incident_io_create_incident_timeline_item']) {
      steps.push(
        await probeTool(call, tools, 'create timeline item', 'incident_io_create_incident_timeline_item', {
          body: {
            idempotency_key: `smoke-timeline-${runId}`,
            incident_id: syntheticIncidentId,
            timestamp: new Date().toISOString(),
            title: `${runId} smoke timeline item`,
            description: 'Probe only — safe to delete.',
          },
        }),
      );
    }
    if (tools['incident_io_update_incident_timeline_item']) {
      steps.push(
        await probeTool(call, tools, 'update timeline item', 'incident_io_update_incident_timeline_item', {
          id: `timeline-smoke-${runId}`,
          body: { title: `${runId} smoke timeline update` },
        }),
      );
    }
    if (tools['incident_io_create_incident_alert']) {
      steps.push(
        await probeTool(call, tools, 'create incident alert', 'incident_io_create_incident_alert', {
          body: {
            alert_id: syntheticAlertId,
            incident_id: syntheticIncidentId,
          },
        }),
      );
    }
    if (tools['incident_io_transition_incident_alert']) {
      steps.push(
        await probeTool(call, tools, 'transition incident alert', 'incident_io_transition_incident_alert', {
          id: `incident-alert-smoke-${runId}`,
          body: { state: 'unrelated' },
        }),
      );
    }
    if (tools['incident_io_add_alert_tags']) {
      steps.push(
        await probeTool(call, tools, 'add alert tags', 'incident_io_add_alert_tags', {
          id: syntheticAlertId,
          body: { tags: [`smoke-${runId}`] },
        }),
      );
    }
    if (tools['incident_io_set_alert_tags']) {
      steps.push(
        await probeTool(call, tools, 'set alert tags', 'incident_io_set_alert_tags', {
          id: syntheticAlertId,
          body: { tags: [`smoke-set-${runId}`] },
        }),
      );
    }
    if (tools['incident_io_remove_alert_tags']) {
      steps.push(
        await probeTool(call, tools, 'remove alert tags', 'incident_io_remove_alert_tags', {
          id: syntheticAlertId,
          body: { tags: [`smoke-${runId}`] },
        }),
      );
    }
    if (tools['incident_io_resolve_alert']) {
      steps.push(
        await probeTool(call, tools, 'resolve alert', 'incident_io_resolve_alert', {
          id: syntheticAlertId,
        }),
      );
    }

    // ---- follow-up lifecycle (unchanged) ----
    let followUpId: string | undefined;
    try {
      const followUp = await call<{ follow_up: { id: string } }>('incident_io_create_follow_up', {
        body: {
          incident_id: incidentId,
          title: `${runId} smoke follow-up`,
          description: 'Automated @mastra/connect smoke test. Safe to delete.',
        },
      });
      followUpId = followUp.follow_up.id;
      steps.push(makeStep('create follow-up', 'incident_io_create_follow_up', 'pass', followUpId));
    } catch (error) {
      steps.push(makeStep('create follow-up', 'incident_io_create_follow_up', 'fail', errorMessage(error)));
    }

    if (followUpId && tools['incident_io_update_follow_up']) {
      try {
        await call('incident_io_update_follow_up', {
          id: followUpId,
          body: {
            title: `${runId} smoke follow-up (edited)`,
            status: 'outstanding',
          },
        });
        steps.push(makeStep('update follow-up', 'incident_io_update_follow_up', 'pass'));
      } catch (error) {
        steps.push(makeStep('update follow-up', 'incident_io_update_follow_up', 'fail', errorMessage(error)));
      }
    }

    if (followUpId && tools['incident_io_get_follow_up']) {
      try {
        await call('incident_io_get_follow_up', { id: followUpId });
        steps.push(makeStep('read follow-up', 'incident_io_get_follow_up', 'pass'));
      } catch (error) {
        steps.push(makeStep('read follow-up', 'incident_io_get_follow_up', 'fail', errorMessage(error)));
      }
    }

    if (tools['incident_io_connect_follow_up_external_issue']) {
      steps.push(
        await probeTool(
          call,
          tools,
          'connect follow-up external issue',
          'incident_io_connect_follow_up_external_issue',
          {
            id: followUpId ?? `follow-up-smoke-${runId}`,
            body: {
              provider: 'github',
              issue_permalink: 'https://github.com/mastra-smoke/incident-io/issues/1',
            },
          },
        ),
      );
    }

    if (followUpId) {
      try {
        await call('incident_io_delete_follow_up', { id: followUpId });
        steps.push(makeStep('delete follow-up', 'incident_io_delete_follow_up', 'pass'));
      } catch (error) {
        log.error(`Failed to delete smoke follow-up ${followUpId}`, errorMessage(error));
        steps.push(makeStep('delete follow-up', 'incident_io_delete_follow_up', 'fail', errorMessage(error)));
      }
    }

    return steps;
  },
};
