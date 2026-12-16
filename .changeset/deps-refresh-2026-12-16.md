---
---

Add a `semver@>=7.0.0 <7.8.6` → 7.8.6 override for the new semver advisory (fixed in 7.8.6). @microsoft/api-extractor and @rushstack/node-core-library pin `~7.7.4`, @hey-api/shared 0.4.5 pins 7.7.4 and postman-collection 5.3.1 (latest) pins 7.7.1, so a lockfile refresh can't reach the fix. Only semver moves in the root lockfile (7.7.1 and 7.7.4 → 7.8.6). No published package changes.
