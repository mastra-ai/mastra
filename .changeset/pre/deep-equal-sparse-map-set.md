---
'@mastra/core': patch
---

Fixed `deepEqual` reporting different values as equal. Sparse arrays now compare holes in both operand orders, and `Map`, `Set` and `RegExp` values are compared by their contents (entries, members, or source and flags) instead of always matching each other and `{}`.
