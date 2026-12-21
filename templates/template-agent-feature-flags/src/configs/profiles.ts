// Configure the PostHog IDs and token variable for each example profile.
export const exampleProfiles = {
  alice: { name: 'Alice', userId: 'alice', organizationId: 'acme', tokenEnv: 'DEMO_ALICE_TOKEN' },
  bob: { name: 'Bob', userId: 'bob', organizationId: 'globex', tokenEnv: 'DEMO_BOB_TOKEN' },
  charlie: { name: 'Charlie', userId: 'charlie', organizationId: 'contoso', tokenEnv: 'DEMO_CHARLIE_TOKEN' },
} as const;
