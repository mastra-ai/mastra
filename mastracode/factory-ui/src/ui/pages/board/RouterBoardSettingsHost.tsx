import { useUnsavedEdits } from '@mastra/react/hooks/factory';
import type { UnsavedEdits } from '@mastra/react/hooks/factory';
import { useMemo } from 'react';
import {
  BoardSettingsHostContext,
  boardLeaveRequest,
  isIntakeProvider,
  MODEL_DEFAULTS_ANCHORS,
} from '@mastra/playground-ui/domains/factory';
import type { BoardLeaveRequest, BoardSettingsHost, IntakeProvider } from '@mastra/playground-ui/domains/factory';
import type { ReactNode } from 'react';
import { useBlocker, useLocation, useNavigate, useSearchParams } from 'react-router';

import { useFactorySkillsQuery } from '../../../hooks/useFactorySkills';
import { useIntakeBindingsQuery } from '../../../hooks/useIntakeConfig';
import { useSourceSuggestions } from '../../../hooks/useSourceSuggestions';
import { useToolCatalogState } from '../../../hooks/useToolCatalog';
import {
  boardConfigPath,
  boardIntakePath,
  INTAKE_ORDER_ANCHOR,
  parseBoardConfigPath,
} from '../../domains/boardConfig/boardConfigPaths';
import { ChatHeaderSidebarTrigger } from '../../domains/chat/components/ChatHeaderSidebarTrigger';
import { boardPath } from '../../domains/factory/boardCatalog';
import { rememberedBoardPath } from '../../domains/factory/services/boardViews';
import { SettingsHrefLink } from '../../domains/settings/components/SettingsHrefLink';
import { newSkillPath, settingsSectionPath, skillPath } from '../../domains/settings/settingsSections';
import { HrefLink } from '../../ui/HrefLink';

/** What `useBoardSettingsLeaveGuard` hands the board's canvas. */
export interface BoardSettingsLeaveGuard extends Pick<UnsavedEdits, 'onDirtyChange' | 'release'> {
  /** Set while a navigation away from unsaved edits is held. */
  leaveRequest: BoardLeaveRequest | undefined;
}

/** The board settings page a path shows, as `factory/board`; undefined off it, routing included. */
function settingsPage(pathname: string): string | undefined {
  const page = parseBoardConfigPath(pathname);
  // Routing has no save bar, so leaving for it counts as leaving the board's settings.
  return page && !page.intake ? `${page.factoryId}/${page.boardId}` : undefined;
}

/**
 * Holds navigation away from a board's settings while its canvas reports unsaved edits. Moving between the board's
 * phases, rules and tests stays.
 */
export function useBoardSettingsLeaveGuard(): BoardSettingsLeaveGuard {
  const edits = useUnsavedEdits();
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    edits.blocksLeave(settingsPage(currentLocation.pathname), settingsPage(nextLocation.pathname)),
  );
  return { onDirtyChange: edits.onDirtyChange, release: edits.release, leaveRequest: boardLeaveRequest(blocker) };
}

const NO_REPOSITORIES: readonly { provider?: IntakeProvider }[] = [];

/** The project's repositories' hosts, then the issue trackers bound to it; the hosts alone when the trackers fail. */
function useIntakeProviders(
  factoryId: string,
  repositories: readonly { provider?: IntakeProvider }[],
): { providers: readonly IntakeProvider[] | undefined; failed: boolean } {
  const bindingsQuery = useIntakeBindingsQuery();
  const bindings = bindingsQuery.data;
  const failed = bindingsQuery.isError;
  const providers = useMemo(() => {
    if (!bindings && !failed) return undefined;
    const providers = new Set<IntakeProvider>(repositories.map(repository => repository.provider ?? 'github'));
    for (const binding of bindings ?? []) {
      if (binding.factoryProjectId === factoryId && isIntakeProvider(binding.integrationId)) {
        providers.add(binding.integrationId);
      }
    }
    return [...providers];
  }, [bindings, failed, factoryId, repositories]);
  return { providers, failed };
}

/** Factory's board settings links and data, read from its router, skills and integrations. */
export function RouterBoardSettingsHost({
  factoryId,
  repositories = NO_REPOSITORIES,
  children,
}: {
  factoryId: string;
  /** The project's repositories; their hosts count as intake sources. */
  repositories?: readonly { provider?: IntakeProvider }[];
  children: ReactNode;
}) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const skills = useFactorySkillsQuery(factoryId).data;
  const sourceSuggestions = useSourceSuggestions(factoryId);
  const toolCatalog = useToolCatalogState();
  const { hash } = useLocation();
  const { providers: intakeProviders, failed: intakeProvidersFailed } = useIntakeProviders(factoryId, repositories);

  const host = useMemo(
    (): BoardSettingsHost => ({
      configHref: (boardId, phaseKey, focus) => boardConfigPath(factoryId, boardId, phaseKey, focus),
      routingHref: (boardId, options) =>
        boardIntakePath(factoryId, boardId, {
          anchor: options?.intakeOrder ? INTAKE_ORDER_ANCHOR : undefined,
          focus: options?.focus,
        }),
      intakeSettingsHref: () => settingsSectionPath(factoryId, 'intake'),
      hash,
      intakeProviders,
      intakeProvidersFailed,
      boardHref: (boardId, options) =>
        options?.view === 'default' ? boardPath(factoryId, boardId) : rememberedBoardPath(factoryId, boardId),
      homeHref: () => `/factories/${factoryId}`,
      skillHref: skillName => skillPath(factoryId, skillName),
      skillsHref: () => settingsSectionPath(factoryId, 'skills'),
      newSkillHref: () => newSkillPath(factoryId),
      modelPacksHref: () => settingsSectionPath(factoryId, 'models', MODEL_DEFAULTS_ANCHORS.factory),
      navigate: (href, options) => void navigate(href, options),
      searchParams,
      tabsLeading: <ChatHeaderSidebarTrigger />,
      LinkComponent: HrefLink,
      SettingsLinkComponent: SettingsHrefLink,
      skills,
      sourceSuggestions,
      toolCatalog,
    }),
    [
      factoryId,
      navigate,
      searchParams,
      skills,
      sourceSuggestions,
      hash,
      intakeProviders,
      intakeProvidersFailed,
      toolCatalog,
    ],
  );

  return <BoardSettingsHostContext.Provider value={host}>{children}</BoardSettingsHostContext.Provider>;
}
