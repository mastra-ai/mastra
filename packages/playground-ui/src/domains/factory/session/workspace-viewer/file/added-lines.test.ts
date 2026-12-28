import { describe, expect, it } from 'vitest';

import { addedLines } from './added-lines';

const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,2 +1,3 @@
 one
-two
+TWO
+--- not a header
@@ -9 +10,2 @@
 ten
+eleven
\\ No newline at end of file
`;

const file = ['one', 'TWO', '--- not a header', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven'];

describe('addedLines', () => {
  it('counts lines through every hunk, past lines that look like a diff header', () => {
    expect([...addedLines(patch, file)]).toEqual([1, 2, 10]);
  });

  it('marks nothing the file no longer holds there, since the two are read apart', () => {
    expect([...addedLines(patch, ['zero', ...file])]).toEqual([]);
  });
});
