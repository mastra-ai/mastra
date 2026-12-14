---
'@mastra/mongodb': patch
---

Added transaction-backed expected-parent checks during Knowledge scope placement. Placements requiring these checks need a replica set or another transaction-capable deployment; other placements remain supported without transactions. Clearing Knowledge data now also removes placement lock records. Initialization propagates transaction-probe failures so a retry can recover the deployment capability.
