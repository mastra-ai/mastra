---
'@mastra/factory': patch
---

Fixed Retry on a Factory phase run the board stopped retrying. The new run now continues the work already in the session for hosted runs too, instead of starting the phase over, and starts again with the full retry budget. A person can now retry a run that failed in a way the board never retries on its own, such as missing git in the workspace, once they have fixed the cause.
