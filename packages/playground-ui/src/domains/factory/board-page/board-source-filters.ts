import { pickedBoardSources, PULL_REQUEST_SOURCE_FILTER } from '@internal/factory-contract';
import type { SourceFilters } from '@mastra/client-js';

import { CARD_SOURCES } from '../board';
import type { CardSourcePresentation } from '../board';

type SourceGlyph = CardSourcePresentation['Icon'];

interface BoardSourceOptionShape {
  /** The key the server filters cards by: `boardSource` of each card's source. */
  value: string;
  label: string;
  /** The mark this source's cards show, so the menu and the cards can't drift apart. */
  Icon: SourceGlyph;
  /** Brand colors belong to the mark, independent of the menu's highlight colors. */
  color: string;
}

/** The providers intake takes new issues and pull requests from, with their names. */
export const INTAKE_PROVIDERS = {
  github: 'GitHub',
  gitlab: 'GitLab',
  linear: 'Linear',
  jira: 'Jira',
  incidentio: 'incident.io',
} as const;

export type IntakeProvider = keyof typeof INTAKE_PROVIDERS;

/** Whether an integration is one intake takes items from. */
export function isIntakeProvider(id: string): id is IntakeProvider {
  return Object.hasOwn(INTAKE_PROVIDERS, id);
}

/** The board's source filter, in menu order. */
export const BOARD_SOURCE_OPTIONS = [
  {
    value: 'github',
    label: INTAKE_PROVIDERS.github,
    Icon: CARD_SOURCES['github-issue'].Icon,
    color: 'var(--foreground)',
  },
  { value: 'gitlab', label: INTAKE_PROVIDERS.gitlab, Icon: CARD_SOURCES['gitlab-issue'].Icon, color: '#FC6D26' },
  { value: 'linear', label: INTAKE_PROVIDERS.linear, Icon: CARD_SOURCES['linear-issue'].Icon, color: '#5E6AD2' },
  { value: 'jira', label: INTAKE_PROVIDERS.jira, Icon: CARD_SOURCES['jira-issue'].Icon, color: '#1868DB' },
  {
    value: 'incidentio',
    label: INTAKE_PROVIDERS.incidentio,
    Icon: CARD_SOURCES['incidentio-follow-up'].Icon,
    color: '#F2555A',
  },
  { value: 'vanta', label: 'Vanta', Icon: CARD_SOURCES['vanta-vulnerability'].Icon, color: '#7B4DFF' },
  {
    value: 'platform',
    label: 'Mastra Alerts',
    Icon: CARD_SOURCES['platform-alert'].Icon,
    color: '#E5484D',
  },
  { value: 'detail', label: 'Detail', Icon: CARD_SOURCES['detail-finding'].Icon, color: 'var(--muted-foreground)' },
  { value: 'manual', label: 'Manual', Icon: CARD_SOURCES.manual.Icon, color: 'var(--muted-foreground)' },
  // Not a provider: any card carrying a pull or merge request, its own or attached to its issue.
  {
    value: PULL_REQUEST_SOURCE_FILTER,
    label: 'Pull requests',
    Icon: CARD_SOURCES['github-pr'].Icon,
    color: 'var(--muted-foreground)',
  },
] as const satisfies readonly BoardSourceOptionShape[];

export type BoardSourceOption = (typeof BOARD_SOURCE_OPTIONS)[number];

/** Source and project filters determine which intake feeds to browse. */
export function hasBoardSourceFilters(filters: SourceFilters): boolean {
  return pickedBoardSources(filters).size > 0;
}
