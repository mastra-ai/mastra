/**
 * Notification `metadata` key for the earliest time a sender wants the
 * notification delivered, as an ISO string. A send has no `deliverAt` input,
 * so a sender that must not be delivered yet (a rate-limited Factory message)
 * asks through metadata, and the code agent's delivery policy defers it.
 */
export const NOTIFICATION_NOT_BEFORE_METADATA_KEY = 'mastracodeNotBefore';
