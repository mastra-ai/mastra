/**
 * Tool-approval state is saved on thread metadata by the agent controller: per-tool
 * rules (`permissionRules`), "Always allow" grants (`toolGrants`), and each session's saved Auto-approve and smart editing choices
 * (`sessionPreferences_<hash>`, found through `sessionPreferencesOwner_<hash>`). Knowledge scopes a host adds to a
 * thread (`mastra__knowledgeScopes`) are server-owned too, since they widen what a run can read. Clients writing
 * thread metadata must not be able to set them, or a metadata write could turn an approval gate off.
 * Every route that writes client-supplied thread metadata must pass it through
 * `withServerOwnedThreadMetadata`.
 */
export function isServerOwnedThreadMetadataKey(key: string): boolean {
  return (
    key === 'permissionRules' ||
    key === 'toolGrants' ||
    key === 'mastra__knowledgeScopes' ||
    key.startsWith('sessionPreferences')
  );
}

/**
 * Drops server-owned keys from client metadata and carries over the stored values, if any,
 * including when the client sends no metadata at all.
 */
export function withServerOwnedThreadMetadata(
  metadata: Record<string, unknown> | undefined,
  stored?: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  const carried = Object.entries(stored ?? {}).filter(([key]) => isServerOwnedThreadMetadataKey(key));
  if (metadata === undefined) return carried.length > 0 ? Object.fromEntries(carried) : undefined;
  const result = Object.fromEntries(Object.entries(metadata).filter(([key]) => !isServerOwnedThreadMetadataKey(key)));
  return { ...result, ...Object.fromEntries(carried) };
}
