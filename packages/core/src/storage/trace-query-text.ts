/**
 * Normalizes text to a space-separated sequence of Unicode words for trace queries.
 * NFC, dotted I, and Greek final sigma handling match the stores' SQL normalization.
 */
export function normalizeTraceQueryText(text: string): string {
  return text
    .normalize('NFC')
    .replace(/\u0130/g, 'i')
    .toLowerCase()
    .replace(/\u03c2/g, '\u03c3')
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(word => word.length > 0)
    .join(' ');
}
