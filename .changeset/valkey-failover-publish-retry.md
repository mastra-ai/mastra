---
'@mastra/valkey-streams': patch
---

Fixed events being lost when Valkey fails over. Publishing now retries `MOVED`, `ASK`, `READONLY`, `TRYAGAIN`, `CLUSTERDOWN`, `MASTERDOWN` and proxy `ERR server closed connection` replies within the publish retry budget, as it already did for `LOADING` and dropped connections. Before, a `finish` event published during a failover could be dropped and leave the run looking stuck.
