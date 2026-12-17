const ORG_ID_PATTERN = /^org_[A-Za-z0-9]+$/;

/**
 * `MASTRA_ORG_ID`, if set. Deploys save it to `.mastra-project.json` and the
 * platform can accept a deploy with an API token even when it is wrong, so a
 * value that isn't an organization ID is rejected before it is used.
 */
export function getEnvOrgId(): string | undefined {
  const envOrgId = process.env.MASTRA_ORG_ID;
  if (!envOrgId) return undefined;
  if (!ORG_ID_PATTERN.test(envOrgId)) {
    throw new Error(
      `MASTRA_ORG_ID must be an organization ID starting with "org_" (got "${envOrgId}"). Run \`mastra auth orgs\` to list your organization IDs.`,
    );
  }
  return envOrgId;
}
