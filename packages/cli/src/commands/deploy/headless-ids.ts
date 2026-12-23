const DOCS_URL = 'https://mastra.ai/reference/cli/mastra#cicd-usage';

const HINTS = {
  org: '  MASTRA_ORG_ID: run `mastra auth orgs` in a signed-in terminal, copy `organizationId` from .mastra-project.json, or copy it from the Mastra dashboard.',
  project:
    '  MASTRA_PROJECT_ID: copy `projectId` from .mastra-project.json, run `mastra projects list`, or copy it from the Mastra dashboard.',
};

/**
 * Builds the error thrown when a headless deploy (MASTRA_API_TOKEN set) is missing
 * the org or project ID. Names only the missing variables and says where to find each.
 */
export function missingHeadlessIdsError(
  missing: { org: boolean; project: boolean },
  alternatives: { org?: string; project?: string } = {},
): Error {
  const names: string[] = [];
  const hints: string[] = [];
  if (missing.org) {
    names.push(alternatives.org ? `MASTRA_ORG_ID (or ${alternatives.org})` : 'MASTRA_ORG_ID');
    hints.push(HINTS.org);
  }
  if (missing.project) {
    names.push(alternatives.project ? `MASTRA_PROJECT_ID (or ${alternatives.project})` : 'MASTRA_PROJECT_ID');
    hints.push(HINTS.project);
  }

  const verb = names.length > 1 ? 'are' : 'is';
  return new Error(
    [`${names.join(' and ')} ${verb} required when MASTRA_API_TOKEN is set.`, ...hints, `See ${DOCS_URL}`].join('\n'),
  );
}
