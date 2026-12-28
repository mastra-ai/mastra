/**
 * Where the pictures in Factory's GitHub reviews are served from. They are drawn in playground-ui's factory domain, and
 * every review already posted keeps pointing at these files on `main`, so a redesign keeps their names.
 */
export const DEFAULT_REVIEW_ASSETS_BASE_URL =
  'https://raw.githubusercontent.com/mastra-ai/mastra/main/packages/playground-ui/src/domains/factory/review-status/assets';

/** The display width, in CSS pixels, of the factory picture; its files are drawn at twice that. */
export const REVIEW_PICTURE_WIDTH = 204;
