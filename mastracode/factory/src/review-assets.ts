/**
 * Where the pictures in Factory's GitHub reviews are served from. A posted review links them forever, so the URL names
 * the commit that drew them (#34687), not `main`: moving or redrawing the files never changes a review already posted.
 * After a redraw, point it at the new commit.
 */
export const DEFAULT_REVIEW_ASSETS_BASE_URL =
  'https://raw.githubusercontent.com/mastra-ai/mastra/4a7e2e75ab6333ca687af09ae6992b54405b16e7/packages/playground-ui/src/domains/factory/review-status/assets';

/** The display width, in CSS pixels, of the factory picture; its files are drawn at twice that. */
export const REVIEW_PICTURE_WIDTH = 204;
