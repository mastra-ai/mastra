/**
 * Where the pictures in Factory's GitHub reviews are served from. A posted review links them forever, so the URL names
 * the commit that drew them (#34687), not `main`: moving or redrawing the files never changes a review already posted.
 * After a redraw, point it at the new commit.
 */
export const DEFAULT_REVIEW_ASSETS_BASE_URL =
  'https://raw.githubusercontent.com/mastra-ai/mastra/4a7e2e75ab6333ca687af09ae6992b54405b16e7/packages/playground-ui/src/domains/factory/review-status/assets';

/** The display width, in CSS pixels, of the factory picture; its files are drawn at twice that. */
export const REVIEW_PICTURE_WIDTH = 204;

/** The display size, in CSS pixels, of the merge-risk meter; its files are drawn at twice that. */
export const MERGE_RISK_METER_SIZE = { width: 204, height: 8 };

/** The pictures' base URL: `FACTORY_REVIEW_ASSETS_BASE_URL` when it is an http(s) URL, else this repository. */
export function reviewAssetsBaseUrl(env: Record<string, string | undefined>): string {
  const configured = env.FACTORY_REVIEW_ASSETS_BASE_URL?.trim().replace(/\/+$/, '');
  // The URL lands in an HTML attribute.
  if (!configured || /["'<>\s]/.test(configured)) return DEFAULT_REVIEW_ASSETS_BASE_URL;
  try {
    const { protocol } = new URL(configured);
    return protocol === 'https:' || protocol === 'http:' ? configured : DEFAULT_REVIEW_ASSETS_BASE_URL;
  } catch {
    return DEFAULT_REVIEW_ASSETS_BASE_URL;
  }
}
