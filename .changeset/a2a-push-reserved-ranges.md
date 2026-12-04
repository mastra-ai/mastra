---
'@mastra/server': patch
---

A2A push notifications now refuse destinations in reserved address ranges (`0.0.0.0/8`, `100.64.0.0/10`, multicast, `::` and IPv4-mapped forms of blocked IPv4 ranges, among others). Delivery to a hostname that resolves to an IPv6 address is now pinned to that address.
