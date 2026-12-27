// Copies use UUID:ordinal. A timestamp tie prefixes the shared point ID, itself possibly a copy.
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const PERSISTED_MESSAGE_ID = new RegExp(`^${UUID}(?::[0-9]{10})?(?::${UUID}:[0-9]{10})*$`, 'i');

export function isPersistedMessageId(messageId: string) {
  return PERSISTED_MESSAGE_ID.test(messageId);
}
