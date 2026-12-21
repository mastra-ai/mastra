---
'@mastra/deployer': patch
---

Fixed `mastra build` replacing dependencies declared as a tarball URL or git source with an invented registry version. A dependency like `"my-pkg": "https://example.com/my-pkg-1.0.0.tgz"` was written to the output `package.json` as `"1.0.0"`, so installing the output failed with E404. URL and git specs (`https:`, `http:`, `git+https:`, `git+ssh:`, `git:`, `github:`) are now written as declared. `file:`, `link:`, `workspace:` and `catalog:` still use the resolved version.
