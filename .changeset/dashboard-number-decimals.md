---
'@mastra/playground-ui': patch
---

Fixed dashboards rounding small non-integer numbers: a count under a thousand now keeps up to two decimals (an average score of 0.85 reads `0.85`, not `1`), on values, tooltips and y-axis ticks. Table value columns also accept the `score` format, shown with two decimals like scores elsewhere.
