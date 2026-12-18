import {
  FactorySettingsHostContext,
  IntakeSection as SharedIntakeSection,
  intakeSourceListing as sourceListing,
} from '@mastra/playground-ui/domains/factory';
import type { IntakeSettingsSource, IntakeSettingsSources } from '@mastra/playground-ui/domains/factory';
import { Txt } from '@mastra/playground-ui/components/Txt';
import type { AnchorHTMLAttributes } from 'react';
import { Link, useParams } from 'react-router';
import { useGithubStatusQuery } from '../../../../hooks/useGithubStatus';
import { useGitLabStatusQuery } from '../../../../hooks/useGitLabData';
import { useIncidentioStatusQuery } from '../../../../hooks/useIncidentioData';
import { useIntakeBindingsQuery, useIntakeConfigQuery } from '../../../../hooks/useIntakeConfig';
import { useJiraStatusQuery } from '../../../../hooks/useJiraData';
import { useLinearStatusQuery } from '../../../../hooks/useLinearData';
import { useOrgKeyAdminQuery } from '../../../../hooks/use-providers';
import { usePlatformConnectionsQuery } from '../../../../hooks/usePlatformConnections';
import { boardIntakePath } from '../../boardConfig/boardConfigPaths';
import { isPlatformConnectUnavailableError } from '../../factory/services/platformConnect';
import { GithubIntakeSection } from './GithubIntakeSection';
import { GitLabIntakeSection } from './GitLabIntakeSection';
import { IncidentioIntakeSection, isIncidentioDirectConfigured } from './IncidentioIntakeSection';
import { JiraIntakeSection } from './JiraIntakeSection';
import { useMastraAlertsStatusQuery } from '../../../../hooks/useMastraAlertsStatus';
import { AlertsIntakeSection, MASTRA_ALERTS_INTEGRATION_ID } from './AlertsIntakeSection';
import { LinearIntakeSection } from './LinearIntakeSection';
import { useVantaStatusQuery, VantaIntakeSection } from './VantaIntakeSection';

function RouterLink({ href = '', ...props }: AnchorHTMLAttributes<HTMLAnchorElement>) {
  return <Link to={href} {...props} />;
}

export function IntakeSection() {
  const { factoryId } = useParams<{ factoryId: string }>();
  const member = useOrgKeyAdminQuery().data === false;
  return (
    <>
      {member && (
        <Txt as="p" variant="caption" tone="muted">
          Only organization admins can change intake settings. You can see what each source brings in.
        </Txt>
      )}
      <FactorySettingsHostContext.Provider
        value={{
          intake: {
            sources: useFactoryIntakeSources(),
            rulesHref: factoryId ? boardIntakePath(factoryId, 'work') : undefined,
            LinkComponent: RouterLink,
          },
        }}
      >
        <SharedIntakeSection />
      </FactorySettingsHostContext.Provider>
    </>
  );
}

function useFactoryIntakeSources(): IntakeSettingsSources {
  const configQuery = useIntakeConfigQuery();
  useIntakeBindingsQuery();
  const github = useGithubStatusQuery();
  const gitlab = useGitLabStatusQuery();
  const linear = useLinearStatusQuery();
  const jira = useJiraStatusQuery();
  const incidentio = useIncidentioStatusQuery();
  const incidentioConnections = usePlatformConnectionsQuery('incident-io');
  const vanta = useVantaStatusQuery();
  const vantaConnections = usePlatformConnectionsQuery('vanta', Boolean(vanta.data));
  const alerts = useMastraAlertsStatusQuery();

  if (configQuery.isPending) return { status: 'pending' };
  if (!configQuery.data) return { status: 'error', onRetry: () => void configQuery.refetch() };

  if (
    github.isPending ||
    gitlab.isPending ||
    linear.isPending ||
    jira.isPending ||
    incidentio.isPending ||
    incidentioConnections.isPending
  ) {
    return { status: 'pending' };
  }

  const props = { config: configQuery.data };
  const incidentioDirect = isIncidentioDirectConfigured(incidentio.data);
  const incidentioPlatformUnavailable =
    incidentioConnections.isError && isPlatformConnectUnavailableError(incidentioConnections.error);
  const githubListing = sourceListing(
    Boolean(github.data?.connected || github.data?.installations.length),
    github.isError || github.data?.reason === 'unavailable',
  );
  const gitlabListing = sourceListing(
    Boolean(gitlab.data?.configured || gitlab.data?.connections?.length),
    gitlab.isError || gitlab.data?.reason === 'unavailable',
  );
  const linearListing = sourceListing(
    Boolean(
      linear.data?.enabled &&
      (linear.data.connected ||
        linear.data.workspaces?.length ||
        props.config.linear.sourceIds?.length ||
        linear.data.migration?.required ||
        linear.data.requiresFreshConnect?.length ||
        linear.data.unidentified?.length),
    ),
    linear.isError || linear.data?.reason === 'unavailable',
  );
  const jiraListing = sourceListing(Boolean(jira.data?.configured || jira.data?.connections?.length), jira.isError);
  // 403/404: Platform connections aren't offered here.
  const incidentioListing =
    incidentioPlatformUnavailable && !incidentioDirect
      ? undefined
      : sourceListing(
          incidentioDirect || Boolean(incidentioConnections.data?.length),
          incidentio.isError || incidentioConnections.isError,
        );
  const vantaListing = sourceListing(
    Boolean(vantaConnections.data?.length),
    vantaConnections.isError && isPlatformConnectUnavailableError(vantaConnections.error),
  );
  // A failed status read stays listed, with its Retry; only a confirmed 404 (null) hides the source.
  const alertsListing = sourceListing(
    Boolean(alerts.data?.connected || props.config[MASTRA_ALERTS_INTEGRATION_ID]?.enabled),
    alerts.isError,
  );
  // Pass gated queries down: a new observer on an errored query refetches on mount and loops the gate.
  const sources = [
    {
      id: 'github',
      listing: githubListing,
      content: <GithubIntakeSection {...props} listed={githubListing !== 'available'} statusQuery={github} />,
    },
    {
      id: 'gitlab',
      listing: gitlabListing,
      content: <GitLabIntakeSection {...props} listed={gitlabListing !== 'available'} statusQuery={gitlab} />,
    },
    {
      id: 'linear',
      listing: linearListing,
      content: <LinearIntakeSection {...props} listed={linearListing !== 'available'} statusQuery={linear} />,
    },
    {
      id: 'jira',
      listing: jiraListing,
      content: <JiraIntakeSection {...props} listed={jiraListing !== 'available'} statusQuery={jira} />,
    },
    {
      id: 'incidentio',
      listing: incidentioListing,
      content: (
        <IncidentioIntakeSection
          {...props}
          listed={incidentioListing !== 'available'}
          statusQuery={incidentio}
          connectionsQuery={incidentioConnections}
        />
      ),
    },
    ...(vanta.data
      ? [
          {
            id: 'vanta',
            listing: vantaListing,
            content: (
              <VantaIntakeSection
                {...props}
                listed={vantaListing !== 'available'}
                statusQuery={vanta}
                connectionsQuery={vantaConnections}
              />
            ),
          },
        ]
      : []),
    ...(alerts.data || alerts.isError
      ? [
          {
            id: 'mastra-alerts',
            listing: alertsListing,
            content: <AlertsIntakeSection {...props} listed={alertsListing !== 'available'} statusQuery={alerts} />,
          },
        ]
      : []),
  ];

  return {
    status: 'success',
    sources: sources.flatMap(({ listing, ...source }): IntakeSettingsSource[] =>
      listing === undefined ? [] : [{ ...source, listing }],
    ),
  };
}
