/** Stored titles keep 80 characters. Counted as code points, so an emoji is one, not two. */
const MAX_TITLE_LENGTH = 80;

/**
 * Cuts the text where the stored title would pass the limit. Titles are trimmed and runs of
 * whitespace collapsed before they are counted, so whitespace that is dropped is not counted here.
 */
export function withinSessionTitleLimit(value: string): string {
  let counted = 0;
  let end = 0;
  let pendingSpace = false;
  for (const character of value) {
    if (/\s/.test(character)) {
      // Leading whitespace is trimmed; a run elsewhere counts as one space, once text follows it.
      pendingSpace = counted > 0;
    } else {
      const needed = pendingSpace ? 2 : 1;
      if (counted + needed > MAX_TITLE_LENGTH) return value.slice(0, end);
      counted += needed;
      pendingSpace = false;
    }
    end += character.length;
  }
  return value;
}
