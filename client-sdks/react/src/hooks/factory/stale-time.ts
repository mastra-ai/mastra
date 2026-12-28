/**
 * How long a read the feed provider refreshes stays fresh. A route loader's read then serves the page
 * that mounts behind it instead of being sent again, whatever the host's default.
 */
export const FEED_STALE_TIME = 30_000;
